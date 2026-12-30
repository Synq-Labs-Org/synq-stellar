/** Disable Zod's Function() JIT probe before any schema loads so strict CSP (no 'unsafe-eval') has zero violations. */
import { z } from "zod";

z.config({ jitless: true });
