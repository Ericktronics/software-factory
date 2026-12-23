// The new-request form of the terminal UI, and the request file it writes.

export interface Form {
  request: string;
  agents: string;
  budget: string;
  // "" keeps the model from config.json.
  model: string;
  deliver: string;
}

export const newForm = (): Form => ({
  request: "",
  agents: "auto",
  budget: "5",
  model: "",
  deliver: "pr",
});

// What the model picker offers. A bigger model costs more per task and may need fewer retries.
export const MODELS = [
  { label: "default", id: "" },
  { label: "haiku", id: "claude-haiku-5-5" },
  { label: "sonnet", id: "claude-sonnet-5-5" },
  { label: "opus", id: "claude-opus-5-5" },
];

// Single line only: a pasted newline would arrive as Enter and submit the form.
export const composeRequest = (f: Form) =>
  `agents: ${f.agents.trim() || "auto"}\nbudget: ${f.budget.trim() || "5"}\n` +
  `${f.model ? `model: ${f.model}\n` : ""}deliver: ${f.deliver}\n\n${f.request.trim()}\n`;
