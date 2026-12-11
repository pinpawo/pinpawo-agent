import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestRenderer } from '@opentui/core/testing';
import { ArtifactPicker } from './artifactPicker';

test('attachment choices select the same URI by mouse and keyboard and restore ordinary terminal mouse behavior', async () => {
  const setup = await createTestRenderer({ width: 70, height: 9, useMouse: false });
  const chosen: string[] = [];
  const picker = new ArtifactPicker(setup.renderer, item => chosen.push(item.uri));
  setup.renderer.root.add(picker.frame);
  const choices = ['one', 'two'].map(id => ({
    uri: `artifact://workspace/session/${id}/file.png`, label: '头图.png',
  }));
  try {
    picker.show(choices);
    await setup.renderOnce();
    assert.match(setup.captureCharFrame(), /头图\.png \(2\)/);
    assert.equal(setup.renderer.useMouse, true);
    await setup.mockMouse.click(5, 2);
    assert.deepEqual(chosen, [choices[1]!.uri]);
    assert.equal(picker.open, false);
    assert.equal(setup.renderer.useMouse, false);

    picker.show(choices);
    picker.handleKey('down');
    picker.handleKey('return');
    assert.deepEqual(chosen, [choices[1]!.uri, choices[1]!.uri]);
    assert.equal(setup.renderer.useMouse, false);
  } finally {
    picker.close();
    setup.renderer.destroy();
  }
});
