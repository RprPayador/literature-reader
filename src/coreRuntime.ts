import os from 'node:os';
import path from 'node:path';
import { LibraryStore } from './libraryStore.js';
import { QaStore } from './qaStore.js';
import { PdfStore } from './store.js';
import { TexTranslationStore } from './texTranslationStore.js';
import { TranslationStore } from './translationStore.js';

export interface CoreOptions {
  pluginRoot: string;
  dataDir: string;
  libraryRoot?: string;
  qaDbPath?: string;
}

export function cliArg(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  if (index >= 0) return process.argv[index + 1];
  return process.argv.find(arg => arg.startsWith(`${flag}=`))?.slice(flag.length + 1);
}

export function resolveCoreOptions(): CoreOptions {
  // Keep existing paths and overrides so old annotations, generated PDFs and library links stay valid.
  return {
    pluginRoot: path.resolve(cliArg('--plugin-root') || process.env.PLUGIN_ROOT || path.resolve(__dirname, '..')),
    dataDir: path.resolve(cliArg('--data-dir') || process.env.PLUGIN_DATA || path.join(
      os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'pdf-reader',
    )),
    libraryRoot: cliArg('--library-root') || process.env.PDF_READER_LIBRARY_ROOT,
    qaDbPath: cliArg('--qa-db'),
  };
}

export function createCore({ dataDir, pluginRoot, libraryRoot, qaDbPath }: CoreOptions) {
  const store = new PdfStore(dataDir);
  const libraryStore = new LibraryStore(dataDir, store, libraryRoot);
  const qaStore = new QaStore(dataDir, qaDbPath);
  const translationStore = new TranslationStore(dataDir, qaStore);
  const texTranslationStore = new TexTranslationStore(dataDir, pluginRoot, store, qaStore);

  store.setOnDocMigratedHook((oldId, newId) => {
    qaStore.migrateDocId(oldId, newId);
    translationStore.migrateDocId(oldId, newId);
    texTranslationStore.migrateDocId(oldId, newId);
  });

  texTranslationStore.setOnCompiledHook(async build => {
    if (!store.getReaderSettings().autoLinkTranslatedPdf) return;
    await libraryStore.linkTranslatedPdf({
      originalDocId: build.docId,
      originalPdfPath: build.originalPdfPath,
      compiledPdfPath: build.pdfPath,
      compiledDocId: build.compiledDocId,
      mode: build.mode,
      targetLang: build.targetLang,
    });
  });

  async function warmUp() {
    try {
      libraryStore.findItemByIdentifier(undefined, undefined, '__warmup__');
      if (!store.getReaderSettings().autoLinkTranslatedPdf) return;
      for (const build of texTranslationStore.listCompiledBuilds()) {
        await libraryStore.linkTranslatedPdf({
          originalDocId: build.docId,
          originalPdfPath: build.originalPdfPath,
          compiledPdfPath: build.pdfPath,
          compiledDocId: build.compiledDocId,
          mode: build.mode,
          targetLang: build.targetLang,
        });
      }
    } catch (error) {
      console.error('[pdf-reader core] Warmup:', error instanceof Error ? error.message : error);
    }
  }

  return { store, libraryStore, qaStore, translationStore, texTranslationStore, warmUp };
}

export type Core = ReturnType<typeof createCore>;
