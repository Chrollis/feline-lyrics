import { BrowserWindow, dialog } from 'electron';
import type { OpenDialogOptions } from 'electron';

const OPEN_FILE_FILTERS = {
  audio: [
    { name: 'Audio', extensions: ['flac', 'mp3', 'wav', 'm4a', 'ogg', 'opus'] },
  ],
  video: [{ name: 'Video', extensions: ['mp4', 'mkv', 'webm', 'mov'] }],
} as const;

/** The native picker, because the renderer cannot see the filesystem at all. */
export async function pickFile(
  kind: 'audio' | 'video' | 'any',
): Promise<string | null> {
  const options: OpenDialogOptions = {
    properties: ['openFile'],
    ...(kind === 'any'
      ? {}
      : {
          filters: OPEN_FILE_FILTERS[kind].map((filter) => ({
            name: filter.name,
            extensions: [...filter.extensions],
          })),
        }),
  };
  const owner = BrowserWindow.getFocusedWindow();
  const result = await (owner
    ? dialog.showOpenDialog(owner, options)
    : dialog.showOpenDialog(options));

  return result.canceled ? null : (result.filePaths[0] ?? null);
}
