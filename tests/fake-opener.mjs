/**
 * tests/fake-opener.mjs — stands in for the default browser in the tests
 * (JOBHUNT_OPENER points here): a posting the dashboard would open is written
 * to FAKE_OPENER_LOG instead, one address a line.
 */

import { appendFileSync } from "node:fs";

if (process.env.FAKE_OPENER_LOG) appendFileSync(process.env.FAKE_OPENER_LOG, `${process.argv[2]}\n`);
