import { isExiftoolLoadedAtom } from '~/atoms/app'

import { jotaiStore } from './jotai'

/**
 * Lightweight stub: standard EXIF metadata is already extracted at build time
 * into photos-manifest.json. Disabling client-side zeroperl.wasm removes ~24 MB
 * from the production bundle.
 */
class ExifToolManagerStatic {
  async load() {
    jotaiStore.set(isExiftoolLoadedAtom, false)
  }

  async parse(_buffer: Blob, _filename?: string): Promise<string> {
    throw new Error('Client-side raw ExifTool WASM is disabled to keep bundle lightweight')
  }
}

export const ExifToolManager = new ExifToolManagerStatic()
