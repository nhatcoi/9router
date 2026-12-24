import { createPiAgent } from "./piAgent.js";

// id -> factory returning { run(prompt, done), busy(), cancel() }.
const FACTORIES = { pi: createPiAgent };

export function createHarness(id, options) {
  return Object.hasOwn(FACTORIES, id) ? FACTORIES[id](options) : null;
}
