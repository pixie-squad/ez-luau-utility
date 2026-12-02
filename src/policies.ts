export type OutputConflict = "dirty-buffer";
export type RemoteUploadVerb = "Create" | "Upload" | "Overwrite";

// .bundle.luau files belong to the extension: they are never used as
// inputs, so existing ones are overwritten unless they have unsaved edits.
export function outputConflict(input: {
  readonly isDirty: boolean;
}): OutputConflict | undefined {
  return input.isDirty ? "dirty-buffer" : undefined;
}

export async function preferBufferedText(
  bufferedText: string | undefined,
  readDiskText: () => Promise<string>
): Promise<string> {
  return bufferedText ?? readDiskText();
}

export function bundleUploadLabel(verb: RemoteUploadVerb): string {
  return `Bundle & ${verb}`;
}

export function remoteUploadChoices(
  verb: RemoteUploadVerb,
  canBundle: boolean
): readonly string[] {
  return canBundle ? [verb, bundleUploadLabel(verb)] : [verb];
}
