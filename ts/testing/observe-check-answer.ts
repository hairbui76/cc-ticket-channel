// Test preload. Signal after AskDesk has installed the check_answer waiter.
import { writeFileSync } from "node:fs";
import { AskDesk } from "../ask-bridge";

const marker = process.env.TEST_CHECK_ANSWER_MARKER;
if (!marker) throw new Error("TEST_CHECK_ANSWER_MARKER is required");
const { get } = Object.getOwnPropertyDescriptor(AskDesk.prototype, "callbacks")!;
Object.defineProperty(AskDesk.prototype, "callbacks", {
  get(this: AskDesk): AskDesk["callbacks"] {
    const callbacks: AskDesk["callbacks"] = get!.call(this);
    return {
      ...callbacks,
      check: (...args) => {
        const outcome = callbacks.check(...args);
        writeFileSync(marker, "");
        return outcome;
      },
    };
  },
});
