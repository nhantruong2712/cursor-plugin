'use strict';
// What each device control does in Cursor, as reported by worklouder_status.
function describeControls(platform) {
  const modifier = platform === 'win32' ? 'Ctrl' : 'Cmd';
  const fromLayer = 'provided by the updated Input layer';
  return {
    agentKeys: 'native agent links',
    dial: 'previous/next observed agent',
    dialPress: `native Enter, ${fromLayer}`,
    newChat: `native ${modifier}+N on the Fast-labeled button, ${fromLayer}`,
    modelPicker: `native ${modifier}+/ on the Fork-labeled button with stick up/down navigation`,
    microphone: `native Ctrl+M while held, ${fromLayer}`,
    send: `native Enter, ${fromLayer}`,
    approve: `native ${modifier}+Enter, ${fromLayer}`,
    decline: `native Escape, ${fromLayer}`,
    otherCommands: 'stick left/right and model parameter cycling are not connected in the Agents Window build',
  };
}

module.exports = { describeControls };
