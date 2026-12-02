--!nocheck
local fs = require("@std/fs")
local json = require("@std/json")
local luau = require("@lute/luau")
local path = require("@std/path")
local printer = require("@std/syntax/printer")
local process = require("@std/process")
local syntax = require("@std/syntax")
local visitor = require("@std/syntax/visitor")

local ERROR_MARKER = {}
local CODE_METATABLE = { __metatable = "ez-luau-utility.code" }

local RESERVED = {
	["and"] = true,
	["break"] = true,
	["continue"] = true,
	["do"] = true,
	["else"] = true,
	["elseif"] = true,
	["end"] = true,
	["export"] = true,
	["false"] = true,
	["for"] = true,
	["function"] = true,
	["if"] = true,
	["in"] = true,
	["local"] = true,
	["nil"] = true,
	["not"] = true,
	["or"] = true,
	["repeat"] = true,
	["return"] = true,
	["then"] = true,
	["true"] = true,
	["type"] = true,
	["typeof"] = true,
	["until"] = true,
	["while"] = true,
}

local SAFE_GLOBALS = {
	assert = assert,
	bit32 = bit32,
	buffer = buffer,
	error = error,
	ipairs = ipairs,
	math = math,
	next = next,
	pairs = pairs,
	rawequal = rawequal,
	rawget = rawget,
	rawlen = rawlen,
	select = select,
	string = string,
	table = table,
	tonumber = tonumber,
	tostring = tostring,
	type = type,
	typeof = typeof,
	utf8 = utf8,
	vector = vector,
}

local function fail(message, file, location)
	error({
		[ERROR_MARKER] = true,
		message = message,
		file = file,
		location = location,
	}, 0)
end

local function code(source)
	if type(source) ~= "string" then
		error("ctx.code expects a string", 2)
	end
	return setmetatable({ source = source }, CODE_METATABLE)
end

local function isCode(value)
	return type(value) == "table" and getmetatable(value) == "ez-luau-utility.code"
end

local function isIdentifier(value)
	return type(value) == "string" and string.match(value, "^[%a_][%w_]*$") ~= nil and not RESERVED[value]
end

local function quote(value)
	local validUtf8 = utf8.len(value) ~= nil
	local parts = table.create(#value + 2)
	table.insert(parts, '"')
	for index = 1, #value do
		local byte = string.byte(value, index)
		if byte == 92 then
			table.insert(parts, "\\\\")
		elseif byte == 34 then
			table.insert(parts, '\\"')
		elseif byte == 10 then
			table.insert(parts, "\\n")
		elseif byte == 13 then
			table.insert(parts, "\\r")
		elseif byte == 9 then
			table.insert(parts, "\\t")
		elseif byte < 32 or byte == 127 or (byte >= 128 and not validUtf8) then
			table.insert(parts, string.format("\\%03d", byte))
		else
			table.insert(parts, string.char(byte))
		end
	end
	table.insert(parts, '"')
	return table.concat(parts)
end

local function numberLiteral(value)
	if value ~= value then
		return "(0 / 0)"
	elseif value == math.huge then
		return "math.huge"
	elseif value == -math.huge then
		return "(-math.huge)"
	elseif value == 0 and 1 / value < 0 then
		return "(-0)"
	end
	local literal = if value == math.floor(value) and math.abs(value) < 2 ^ 53
		then string.format("%d", value)
		else string.format("%.17g", value)
	return if value < 0 then `({literal})` else literal
end

local keyOrder = { boolean = 1, number = 2, string = 3 }

local function compareKeys(left, right)
	local leftType = type(left)
	local rightType = type(right)
	if leftType ~= rightType then
		return keyOrder[leftType] < keyOrder[rightType]
	elseif leftType == "boolean" then
		return not left and right
	end
	return left < right
end

local serialize

local function serializeTable(value, seen)
	if seen[value] then
		error("macro results cannot contain cyclic tables", 0)
	end
	seen[value] = true

	local keys = {}
	for key in value do
		local keyType = type(key)
		if keyType ~= "boolean" and keyType ~= "number" and keyType ~= "string" then
			error(`macro result table keys must be booleans, numbers, or strings; got {keyType}`, 0)
		end
		table.insert(keys, key)
	end

	local length = #value
	local parts = {}
	if #keys == length then
		for index = 1, length do
			table.insert(parts, serialize(value[index], seen))
		end
	else
		table.sort(keys, compareKeys)
		for _, key in keys do
			local keyText = if isIdentifier(key) then key else `[{serialize(key, seen)}]`
			table.insert(parts, `{keyText} = {serialize(value[key], seen)}`)
		end
	end

	seen[value] = nil
	return if #parts == 0 then "{}" else `\{ {table.concat(parts, ", ")} \}`
end

function serialize(value, seen)
	local valueType = typeof(value)
	if isCode(value) then
		return `({value.source})`
	elseif valueType == "nil" then
		return "nil"
	elseif valueType == "boolean" then
		return if value then "true" else "false"
	elseif valueType == "number" then
		return numberLiteral(value)
	elseif valueType == "string" then
		return quote(value)
	elseif valueType == "buffer" then
		return `buffer.fromstring({quote(buffer.tostring(value))})`
	elseif valueType == "table" then
		return serializeTable(value, seen)
	end
	error(`macro results cannot contain {valueType} values`, 0)
end

local function pathString(value)
	return tostring(value)
end

local function toPosix(value)
	return string.gsub(value, "\\", "/")
end

local function relativeWithin(root, target)
	local ok, relative = pcall(path.relative, root, target)
	if not ok then
		return nil
	end
	relative = pathString(relative)
	if relative == ".." or string.match(relative, "^%.%.[/\\]") ~= nil or path.isAbsolute(relative) then
		return nil
	end
	return relative
end

local configPath = process.args[2]
if configPath == nil then
	error("missing macro runner configuration path")
end
local config = json.deserialize(fs.readFileToString(configPath))
local workspaceRoot = config.workspaceRoot
local stagingRoot = config.stagingRoot

local function writeFailure(problem)
	fs.writeStringToFile(config.resultPath, json.serialize(problem))
end

local function stagedPathFor(target)
	local relative = relativeWithin(workspaceRoot, target)
	if relative == nil then
		return nil
	end
	local staged = pathString(path.join(stagingRoot, relative))
	if fs.exists(staged) and fs.type(staged) == "file" then
		return staged
	end
	return nil
end

local function resolveUserPath(directory, value)
	if type(value) ~= "string" or value == "" then
		error("expected a non-empty path string", 3)
	end
	return pathString(path.resolve(directory, value))
end

local function makeContext(file, macroName, node)
	local absoluteFile = pathString(path.join(workspaceRoot, file))
	local directory = pathString(path.dirname(absoluteFile))
	local context = {
		absoluteFile = absoluteFile,
		column = node.location.beginColumn,
		directory = directory,
		file = toPosix(file),
		line = node.location.beginLine,
		macro = macroName,
		workspaceRoot = workspaceRoot,
		code = code,
	}

	function context.resolve(value)
		return resolveUserPath(directory, value)
	end

	function context.exists(value)
		local target = resolveUserPath(directory, value)
		return stagedPathFor(target) ~= nil or fs.exists(target)
	end

	function context.read(value)
		local target = resolveUserPath(directory, value)
		return fs.readFileToString(stagedPathFor(target) or target)
	end

	return table.freeze(context)
end

local function loadMacros()
	local ok, loaded = pcall(require, config.macroModule)
	if not ok then
		fail(`Unable to load macros: {tostring(loaded)}`, config.macroFile)
	end
	if type(loaded) ~= "table" then
		fail("The macro file must return a table of macro functions.", config.macroFile)
	end

	local macros = {}
	for name, macro in loaded do
		if not isIdentifier(name) then
			fail(`Macro names must be valid Luau identifiers; got {tostring(name)}.`, config.macroFile)
		end
		if type(macro) ~= "function" then
			fail(`Macro {name} must be a function.`, config.macroFile)
		end
		macros[name] = macro
	end
	return macros
end

local macros = loadMacros()

local function macroName(node)
	if node == nil or node.tag ~= "call" or node.self or node.func.tag ~= "global" then
		return nil
	end
	local name = node.func.name.text
	return if macros[name] ~= nil then name else nil
end

local function callMacro(file, name, node, values)
	local context = makeContext(file, name, node)
	local results = table.pack(macros[name](context, table.unpack(values, 1, values.n)))
	if results.n > 1 then
		error(`macro {name} returned {results.n} values; macros must return at most one value`, 0)
	end
	return results[1]
end

local function evaluateArguments(file, node)
	local arguments = {}
	for _, argument in node.arguments do
		table.insert(arguments, printer.printNode(argument.node))
	end
	if #arguments == 0 then
		return table.pack()
	end

	local environment = table.clone(SAFE_GLOBALS)
	for name in macros do
		environment[name] = function(...)
			return callMacro(file, name, node, table.pack(...))
		end
	end
	setmetatable(environment, {
		__index = function(_, key)
			error(`macro arguments must be compile-time values; {tostring(key)} is not available`, 2)
		end,
	})

	local source = "return " .. table.concat(arguments, "\n,")
	local chunk = luau.load(luau.compile(source), `={file}:{node.location.beginLine}`, environment)
	return table.pack(chunk())
end

local function expandCall(file, node, isStatement, needsParentheses)
	local name = macroName(node)
	local ok, result = pcall(function()
		local value = callMacro(file, name, node, evaluateArguments(file, node))
		if isStatement then
			if value == nil then
				return "do end"
			elseif isCode(value) then
				return value.source
			end
			error(`macro {name} was used as a statement, so it must return nil or ctx.code(...)`, 0)
		end

		local literal = serialize(value, {})
		return if needsParentheses and not isCode(value) then `({literal})` else literal
	end)
	if ok then
		return result
	end
	if type(result) == "table" and result[ERROR_MARKER] then
		error(result, 0)
	end
	fail(`Macro {name} failed: {tostring(result)}`, file, node.location)
end

local function mayUseMacro(source)
	for name in macros do
		if string.find(source, name, 1, true) ~= nil then
			return true
		end
	end
	return false
end

local function expandFile(file)
	local stagedFile = pathString(path.join(stagingRoot, file))
	local source = fs.readFileToString(stagedFile)
	if not mayUseMacro(source) then
		return
	end

	local parsedOk, parsed = pcall(syntax.parse, source)
	if not parsedOk then
		fail(`Unable to parse file for macro expansion: {tostring(parsed)}`, file)
	end

	local replacements = {}
	local statements = {}
	local parenthesized = {}
	local expansions = 0
	local expander = visitor.create()

	local function markParentheses(node)
		if macroName(node) ~= nil then
			parenthesized[node] = true
		end
	end

	expander.visitStatExpr = function(node)
		if macroName(node.expression) ~= nil then
			statements[node.expression] = true
		end
		return true
	end
	expander.visitExprIndexName = function(node)
		markParentheses(node.expression)
		return true
	end
	expander.visitExprIndexExpr = function(node)
		markParentheses(node.expression)
		return true
	end
	expander.visitExprUnary = function(node)
		markParentheses(node.operand)
		return true
	end
	expander.visitExprCall = function(node)
		markParentheses(node.func)
		if macroName(node) == nil then
			return true
		end
		replacements[node] = expandCall(file, node, statements[node] == true, parenthesized[node] == true)
		expansions += 1
		return false
	end

	visitor.visitBlock(parsed.root, expander)
	if expansions == 0 then
		return
	end

	local expanded = printer.printFile(parsed, replacements)
	local expandedOk, problem = pcall(syntax.parse, expanded)
	if not expandedOk then
		fail(`Macro expansion produced invalid Luau: {tostring(problem)}`, file)
	end
	fs.writeStringToFile(stagedFile, expanded)
end

local ok, problem = pcall(function()
	for _, file in config.files do
		expandFile(file)
	end
end)

if not ok then
	if type(problem) == "table" and problem[ERROR_MARKER] then
		local failure = { message = problem.message, file = problem.file }
		if problem.location ~= nil then
			failure.beginLine = problem.location.beginLine
			failure.beginColumn = problem.location.beginColumn
			failure.endLine = problem.location.endLine
			failure.endColumn = problem.location.endColumn
		end
		writeFailure(failure)
	else
		writeFailure({ message = tostring(problem) })
	end
	process.exit(1)
end

