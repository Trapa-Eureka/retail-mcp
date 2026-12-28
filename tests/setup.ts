import { afterEach, inject } from "vitest";
import { closeTestWarehouses, useWarehouseSnapshot } from "../src/mocks/pglite.js";

useWarehouseSnapshot(inject("warehouseSnapshotPath"));

afterEach(closeTestWarehouses);
