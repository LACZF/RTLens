/**
 * The two VSIX variants are told apart by extension id, and the Surfer surface
 * is named in one place so the build tool and the extension cannot drift.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';

import {
  FULL_EXTENSION_NAME,
  LITE_EXTENSION_NAME,
  SURFER_COMMAND_IDS,
  SURFER_LANGUAGE_ID,
  SURFER_VIEW_TYPE,
  isLiteExtensionId,
} from '../core/variant';

test('variant names and Surfer ids are the production values', () => {
  assert.equal(FULL_EXTENSION_NAME, 'rtlens');
  assert.equal(LITE_EXTENSION_NAME, 'rtlens-lite');
  assert.equal(SURFER_VIEW_TYPE, 'rtlens.surferWaveform');
  assert.equal(SURFER_LANGUAGE_ID, 'wave-file');
  assert.deepEqual(SURFER_COMMAND_IDS, [
    'hdl.connectView.openSurferWaveform',
    'hdl.connectView.addSignalToSurfer',
    'hdl.connectView.toggleSurferMenu',
  ]);
});

test('an id with the lite name is the lite variant, whatever the publisher', () => {
  assert.equal(isLiteExtensionId('local.rtlens-lite'), true);
  assert.equal(isLiteExtensionId('rtlens-lite'), true);
  assert.equal(isLiteExtensionId('some-publisher.rtlens-lite'), true);
});

test('full and missing ids are not the lite variant', () => {
  assert.equal(isLiteExtensionId('local.rtlens'), false);
  assert.equal(isLiteExtensionId('rtlens'), false);
  assert.equal(isLiteExtensionId(undefined), false);
  assert.equal(isLiteExtensionId(''), false);
  assert.equal(isLiteExtensionId('rtlens-lite-preview'), false);
});
