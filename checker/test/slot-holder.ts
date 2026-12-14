// Test helper for validation-slot.test.ts: takes a validation slot for the checkout given as the first argument,
// prints "held <slot>" and keeps it until killed.
import { acquireValidationSlot } from "../src/validation-slot.ts";

const slot = await acquireValidationSlot(process.argv[2] ?? ".", "validate");
process.stdout.write(`held ${slot.index}\n`);
setInterval(() => {}, 60_000);
