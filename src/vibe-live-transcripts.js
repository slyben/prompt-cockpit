// Transcripts of the Vibe sessions this process is running. vibe-acp refuses
// session/load for a session another process holds, and Cockpit's own live
// vibe-acp holds it, so history reads for a live session are served from here.
import { coalesceAssistantMessages } from './grok-messages.js';

const live = new Map(); // sessionId -> transcript

export function createVibeTranscript() {
  const messages = [];
  const toolUses = new Map(); // tool_use id -> block, for later input changes

  return {
    add(message) {
      const content = message?.message?.content;
      const first = Array.isArray(content) ? content[0] : null;
      if (first?.input_update) {
        const block = toolUses.get(first.id);
        if (block) block.input = first.input;
        return;
      }
      const copy = structuredClone(message);
      if (first?.type === 'tool_use') toolUses.set(first.id, copy.message.content[0]);
      messages.push(copy);
    },
    // coalescing mutates the blocks it merges, so hand it a copy
    read: () => coalesceAssistantMessages(structuredClone(messages)),
  };
}

export function registerVibeTranscript(sessionId, transcript) {
  if (sessionId) live.set(sessionId, transcript);
}

export function unregisterVibeTranscript(sessionId, transcript) {
  if (live.get(sessionId) === transcript) live.delete(sessionId);
}

export function liveVibeTranscript(sessionId) {
  return live.get(sessionId)?.read() ?? null;
}
