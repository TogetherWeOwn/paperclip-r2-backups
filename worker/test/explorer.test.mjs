// Main's Explorer contract, run against the native adapter. Each deliberate difference says so.
import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.ts";
import { env, encode, certsFetch, request, path } from "./fixtures.mjs";

globalThis.fetch = certsFetch();
const run = (req, BACKUPS) => worker.fetch(req, { ...env, BACKUPS }, {});
const noR2 = new Proxy({}, { get() { assert.fail("unexpected R2 access"); } });

test("adapter accepts valid completion and strips only unknown fields", async () => {
  const parts = [{ etag: '"second opaque"', partNumber: 2, extra: 1 }, { etag: "first opaque", partNumber: 1 }];
  const calls = [];
  const bucket = {
    resumeMultipartUpload(key, id) {
      calls.push([key, id]);
      return { async complete(actual) { calls.push(actual); return { key }; } };
    },
  };
  const response = await run(request(path("multipart/complete"), {
    body: { key: encode("db/☃"), uploadId: "fixture-upload", parts, unknown: "stripped" },
  }), bucket);
  assert.equal(response.status, 200);
  assert.deepEqual(calls, [["db/☃", "fixture-upload"], [{ etag: '"second opaque"', partNumber: 2 }, { etag: "first opaque", partNumber: 1 }]]);
  assert.equal((await response.json()).success, true);
});

test("adapter metadata records and list-query representation stay compatible", async () => {
  const calls = [];
  const bucket = {
    async get(key) { calls.push(["get", key]); return { body: "fixture" }; },
    async put(key, body, options) { calls.push(["put", key, body, options]); return { key }; },
    async list(options) { calls.push(["list", options]); return { objects: [], truncated: false }; },
  };
  const metadata = { customMetadata: { label: "☃" }, httpMetadata: { contentType: "text/plain" } };
  const response = await run(request(path(encodeURIComponent(encode("db/file"))), { body: metadata }), bucket);
  assert.equal(response.status, 200);
  const [, , , options] = calls[1];
  assert.deepEqual(calls[1].slice(0, 3), ["put", "db/file", "fixture"]);
  assert.deepEqual({ ...options, customMetadata: { ...options.customMetadata } }, metadata);
  // Difference: R2 stores strings, so a nested value is rejected instead of stringified.
  const nested = { ...metadata, customMetadata: { nested: { fixture: [1, 2] } } };
  assert.equal((await run(request(path(encodeURIComponent(encode("db/file"))), { body: nested }), noR2)).status, 400);
  const list = await run(request("/api/buckets/BACKUPS?include=httpMetadata&include=customMetadata&limit=1&prefix=" + encodeURIComponent(encode("db/")), { method: "GET" }), bucket);
  assert.equal(list.status, 200);
  assert.deepEqual(calls[2][1].include, ["httpMetadata", "customMetadata"]);
  assert.equal(calls[2][1].prefix, "db/");
  assert.equal(calls[2][1].limit, 1);
});

test("adapter decodes a metadata key once and never reaches storage for a double-encoded key", async () => {
  const calls = [];
  const bucket = {
    async get(key) { calls.push(["get", key]); return { body: "fixture" }; },
    async put(key) { calls.push(["put", key]); return { key }; },
  };
  const body = { customMetadata: {}, httpMetadata: {} };
  const once = (key) => path(encodeURIComponent(encode(key)));
  const twice = (key) => path(encodeURIComponent(encodeURIComponent(encode(key))));
  for (const WRITE_PREFIXES of ["*", undefined]) {
    const send = (route, BACKUPS) => worker.fetch(request(route, { body }), { ...env, BACKUPS, WRITE_PREFIXES }, {});
    assert.equal((await send(once("db/a"), bucket)).status, 200);
    // Difference: Explorer decoded twice. The shipped client never sends this form.
    assert.equal((await send(twice("db/a"), noR2)).status, 404);
  }
  assert.deepEqual(calls, [["get", "db/a"], ["put", "db/a"], ["get", "db/a"], ["put", "db/a"]]);
  for (const route of [once, twice]) {
    assert.equal((await run(request(route("outside/ax"), { body }), noR2)).status, 403);
    assert.equal((await run(request(route("db/" + "a".repeat(1022)), { body }), noR2)).status, 400);
  }
});

test("raw base64 keys containing a slash stay editable inside managed prefixes only", async () => {
  const calls = [];
  const bucket = {
    async get(key) { calls.push(["get", key]); return { body: "fixture" }; },
    async put(key) { calls.push(["put", key]); return { key }; },
  };
  const body = { customMetadata: {}, httpMetadata: {} };
  assert.ok(encode("db/???").includes("/") && encode("no/???").includes("/"));
  assert.equal((await run(request(path(encode("db/???")), { body }), bucket)).status, 200);
  assert.deepEqual(calls, [["get", "db/???"], ["put", "db/???"]]);
  assert.equal((await run(request(path(encode("no/???")), { body }), noR2)).status, 403);
  assert.equal((await run(request(path(encode("db/???")), { body: "{" }), noR2)).status, 400);
});

test("adapter multipart create/upload and object upload retain streams", async () => {
  const calls = [];
  const bucket = {
    async createMultipartUpload(key, options) { calls.push(["create", key, options]); return { key, uploadId: "upload" }; },
    resumeMultipartUpload(key, id) { return { async uploadPart(number, stream) {
      calls.push(["part", key, id, number, await new Response(stream).text()]); return { etag: "opaque", partNumber: number };
    } }; },
    async put(key, stream, options) { calls.push(["put", key, await new Response(stream).text(), options]); return { key }; },
  };
  const metadata = encode(JSON.stringify({ contentType: "text/plain" }));
  const query = `?key=${encodeURIComponent(encode("db/file"))}&httpMetadata=${encodeURIComponent(metadata)}`;
  assert.equal((await run(request(path("multipart/create") + query), bucket)).status, 200);
  assert.equal((await run(request(path("multipart/upload") + `?key=${encodeURIComponent(encode("db/file"))}&uploadId=upload&partNumber=2`, { body: "part data", headers: { "content-type": "multipart/form-data" } }), bucket)).status, 200);
  assert.equal((await run(request(path("upload") + query, { body: "object data", headers: { "content-type": "multipart/form-data" } }), bucket)).status, 200);
  assert.deepEqual(calls[0], ["create", "db/file", { httpMetadata: { contentType: "text/plain" }, customMetadata: undefined }]);
  assert.deepEqual(calls[1], ["part", "db/file", "upload", 2, "part data"]);
  assert.equal(calls[2][2], "object data");
});

test("adapter preserves copy authorization and hides service error detail", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const calls = [];
  const bucket = {
    async get(key) { calls.push(["get", key]); return { body: "fixture", customMetadata: {}, httpMetadata: {} }; },
    async put(key) { calls.push(["put", key]); return { key }; },
    resumeMultipartUpload() { return { async complete() { throw new Error("fixture upload unavailable"); } }; },
  };
  const copy = await run(request(path("copy"), { body: { sourceKey: encode("outside/source"), destinationKey: encode("db/destination") } }), bucket);
  assert.equal(copy.status, 200);
  assert.deepEqual(calls, [["get", "outside/source"], ["put", "db/destination"]]);
  const completion = await run(request(path("multipart/complete"), {
    body: { key: encode("db/file"), uploadId: "upload", parts: [{ etag: "opaque", partNumber: 1 }] },
  }), bucket);
  // Difference: Explorer returned 400 with the storage error text.
  assert.equal(completion.status, 500);
  assert.deepEqual(await completion.json(), { msg: "Internal server error" });
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [["Backup console operation failed"]]);
});

test("supported routing encodings retain valid folder behavior", async () => {
  const written = [];
  const bucket = { async put(key) { written.push(key); return { key }; } };
  for (const route of ["/api/%62uckets/BACKUPS/folder", "/%61pi/buckets/BACKUPS/folder", "/api/buckets/BACKUPS/%66older"]) {
    const response = await run(request(route, { body: { key: encode("db/fixture") } }), bucket);
    assert.equal(response.status, 200);
  }
  assert.deepEqual(written, ["db/fixture/", "db/fixture/", "db/fixture/"]);
  for (const key of ["db/" + "a".repeat(1020), "db/" + "a".repeat(1020) + "/"]) {
    assert.equal((await run(request(path("folder"), { body: { key: encode(key) } }), bucket)).status, 200);
    assert.equal(new TextEncoder().encode(written.at(-1)).length, 1024);
  }
  const rejected = await run(request(path("folder"), { body: { key: encode("db/" + "a".repeat(1021)) } }), noR2);
  assert.equal(rejected.status, 400);
});

test("route aliases, methods and malformed controls cannot bypass the wrapper", async () => {
  for (const route of ["multipart/complete", "multipart/complete/", "multipart%2Fcomplete", "%6dove", "folder/"]) {
    const response = await run(request(path(route), { body: "null" }), noR2);
    assert.ok(response.status >= 400);
  }
  for (const method of ["PUT", "PATCH", "DELETE"]) {
    const response = await run(request(path("multipart/complete"), { method, body: {} }), noR2);
    assert.ok(response.status >= 400);
  }
  const response = await run(request(path("multipart/complete"), { body: {
    key: encode("db/file"), uploadId: "upload", parts: [null],
  } }), noR2);
  assert.equal(response.status, 400);
  assert.equal(response.headers.get("cache-control"), "no-store");
});
