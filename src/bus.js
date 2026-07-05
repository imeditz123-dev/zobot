import { EventEmitter } from 'node:events';

// In-process event bus. The loop emits live "activity" (reading/typing/…) and the
// dashboard server forwards those to the browser over SSE for real-time indicators.
export const bus = new EventEmitter();
bus.setMaxListeners(50);

// phase: 'reading' | 'typing' | 'idle' ; seconds = duration of this phase
export function emitActivity(fan_uuid, phase, seconds = 0) {
  bus.emit('activity', { fan_uuid, phase, seconds, at: Date.now() });
}
