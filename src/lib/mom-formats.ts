/** The ways a MOM can be written: a series picks its own in its settings, a one-time meeting on its page. */
export const MOM_FORMATS: { value: "timeline" | "points"; label: string; hint: string; sample: string }[] = [
  { value: "timeline", label: "With timeline", hint: "Tasks by when they are due: for completion by the next meeting, in progress, on hold, upcoming release.", sample: "InOut\nTasks for Completion by 10/12/2026 (Thursday):\n• Add the overtime column in the Monthly Report." },
  { value: "points", label: "Discussion points", hint: "No dates: each point as a short topic and what was decided or will be done.", sample: "InOut\nOvertime Configuration: Overtime will be on by default for a new company." },
];
