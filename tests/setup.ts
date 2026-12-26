import { afterEach } from "vitest";
import { closeTestWarehouses } from "../src/mocks/pglite.js";

afterEach(closeTestWarehouses);
