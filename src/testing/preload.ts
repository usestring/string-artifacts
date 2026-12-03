import { afterAll, beforeAll, beforeEach } from "bun:test";

import { dropEarlierSchemas, prepareTestStorage, removeTestStorage } from "./fakes";

beforeAll(prepareTestStorage, 30_000);
beforeEach(dropEarlierSchemas);
// WHY: bun test fires no exit event in the test process, so cleanup hangs off the run's last hook instead. Dropping
// the run's database and emptying the bucket can take minutes on a slow CI runner.
afterAll(removeTestStorage, 300_000);
