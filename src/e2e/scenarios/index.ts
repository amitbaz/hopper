// The scenario table. A new scenario is a new entry; the harness does not change.
import type { Scenario } from "../suite.ts";
import { decide } from "./decide.ts";
import { singleTicket } from "./single-ticket.ts";

export const SCENARIOS: Scenario[] = [singleTicket, decide];
