// Harnesses the voice page can hand requests to. Safe to import in the browser;
// the server side of each entry is registered in harnesses.js.
export const HARNESSES = [
  { id: "none", name: "Chat only", description: "Talk only. Nothing runs on this computer." },
  { id: "pi", name: "pi", description: "Read-only: system info and files in ~/.9router/voice-workspace." },
];
