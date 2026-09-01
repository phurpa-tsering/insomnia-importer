/**
 * Insomnia Collection Importer Extension
 *
 * Imports Insomnia v4 (.json) and v5 (.yaml/.yml/.json) export files and
 * converts them to Voiden .void request files.
 *
 * Features:
 * - Import Insomnia v4 export JSON files and v5 export YAML/JSON files
 * - Automatic conversion to Voiden's .void format
 * - Preserves folder (request_group) structure
 * - Supports headers, request bodies, query parameters, and authentication
 * - Progress tracking during import
 */

import { PluginContext } from '@voiden/sdk/ui';
import React from 'react';
import { InsomniaImportButton } from './components/InsomniaImportButton';

const insomniaImportPlugin = (context: PluginContext) => {
  const showToast = (context as any)?.ui?.showToast as
    | ((message: string, type?: 'info' | 'success' | 'warning' | 'error') => void)
    | undefined;

  return {
    onload: () => {
      context.registerEditorAction({
        id: 'insomnia-import-button',
        component: (props: any) =>
          React.createElement(InsomniaImportButton, {
            ...props,
            showToast,
          }),
        predicate: (tab) => {
          // Show for .json (v4) or .yaml/.yml/.json (v5) files that look like Insomnia exports
          const title = tab.title ?? '';
          const isCandidateFile = title.endsWith('.json') || title.endsWith('.yaml') || title.endsWith('.yml');
          if (!isCandidateFile) return false;

          // Insomnia's format markers sit in the top-level export metadata, so a
          // bounded prefix is enough — keeps this independent of file size instead
          // of rescanning the full buffer on every render.
          const c = (tab.content ?? '').slice(0, 65536);
          const isV4 = c.includes('__export_format') || c.includes('"_type":"export"') || c.includes('"_type": "export"');
          // v5's `type:` marker has multiple variants sharing one naming
          // convention — `collection.insomnia.rest/5.0` for a plain
          // collection, `spec.insomnia.rest/5.0` for a collection that also
          // embeds a linked OpenAPI spec (a real, common shape — confirmed
          // via Kong/insomnia's own v5 format PR), and potentially others
          // (environment, unit test suite, ...). Matching the shared
          // `insomnia.rest/` suffix instead of one specific variant catches
          // all of them, not just the one this used to hardcode.
          const isV5 = c.includes('insomnia.rest/');
          return isV4 || isV5;
        },
      });
    },
    onunload: () => {},
  };
};

export default insomniaImportPlugin;
