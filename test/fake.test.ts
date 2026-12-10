import { FakeBackend } from "../src/backends/fake.ts";
import { backendConformance } from "./conformance.ts";

backendConformance("fake", { make: () => new FakeBackend(), image: "fake:latest" });
