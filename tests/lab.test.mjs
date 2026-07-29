import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import {
  buildTelemetry,
  createServer,
  runModel,
} from "../src/server.mjs";

let server;
let baseUrl;

before(async () => {
  server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  if (!server) return;
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

test("default HTTP success hides 24,000 rejected spans", () => {
  const result = runModel();

  assert.equal(result.response.httpStatus, 200);
  assert.equal(result.inputs.batches, 30);
  assert.equal(result.actual.sentSpans, 300_000);
  assert.equal(result.actual.acceptedSpans, 276_000);
  assert.equal(result.actual.rejectedSpans, 24_000);
  assert.equal(result.actual.deliveryBasisPoints, 9_200);
  assert.equal(result.summary.visibilityGapBasisPoints, 800);
  assert.equal(result.response.retryAllowed, false);
});

test("status-only and response-aware monitors see different outcomes", () => {
  const result = runModel();
  const broken = result.monitors.find((monitor) => monitor.id === "status-only");
  const aware = result.monitors.find(
    (monitor) => monitor.id === "partial-aware",
  );

  assert.equal(broken.apparentRequestSuccessBasisPoints, 10_000);
  assert.equal(broken.observedRejectedSpans, 0);
  assert.equal(broken.unaccountedSpans, 24_000);
  assert.equal(aware.observedRejectedSpans, 24_000);
  assert.equal(aware.unaccountedSpans, 0);
});

test("zero rejection produces a true full-success response", () => {
  const result = runModel({ rejectionRateBasisPoints: 0 });

  assert.equal(result.response.partialSuccessPopulated, false);
  assert.equal(result.response.partialSuccess, null);
  assert.equal(result.actual.rejectedSpans, 0);
  assert.equal(result.actual.deliveryBasisPoints, 10_000);
  assert.equal(result.summary.partialSuccessResponses, 0);
});

test("the Jsonnet model clamps hostile or oversized inputs", () => {
  const result = runModel({
    batches: -50,
    spansPerBatch: 999_999,
    rejectionRateBasisPoints: 99_999,
  });

  assert.equal(result.inputs.batches, 1);
  assert.equal(result.inputs.spansPerBatch, 100_000);
  assert.equal(result.inputs.rejectionRateBasisPoints, 5_000);
  assert.equal(result.actual.rejectedSpans, 50_000);
});

test("OTLP metrics count rejected spans as failed exporter outcomes", () => {
  const telemetry = buildTelemetry();
  const metrics =
    telemetry.metrics.resourceMetrics[0].scopeMetrics[0].metrics;
  const exporterMetric = metrics.find(
    (metric) => metric.name === "otel.sdk.exporter.span.exported",
  );
  const rejectedPoint = exporterMetric.sum.dataPoints.find((point) =>
    point.attributes.some(
      (item) =>
        item.key === "error.type" &&
        item.value.stringValue === "rejected",
    )
  );
  const requestMetric = metrics.find(
    (metric) => metric.name === "lab.otlp.export.request.count",
  );

  assert.equal(exporterMetric.sum.dataPoints[0].asInt, "276000");
  assert.equal(rejectedPoint.asInt, "24000");
  assert.equal(requestMetric.sum.dataPoints[0].asInt, "30");
});

test("OTLP traces and logs preserve the response-body evidence", () => {
  const telemetry = buildTelemetry();
  const spans =
    telemetry.traces.resourceSpans[0].scopeSpans[0].spans;
  const statusOnly = spans.find((span) =>
    span.attributes.some(
      (item) =>
        item.key === "lab.monitor.strategy" &&
        item.value.stringValue === "status-only",
    )
  );
  const aware = spans.find((span) =>
    span.attributes.some(
      (item) =>
        item.key === "lab.monitor.strategy" &&
        item.value.stringValue === "partial-aware",
    )
  );
  const logs =
    telemetry.logs.resourceLogs[0].scopeLogs[0].logRecords;

  assert.equal(statusOnly.events.length, 0);
  assert.equal(aware.events[0].name, "otlp.partial_success");
  assert.equal(logs.length, 2);
  assert.equal(logs[1].severityText, "WARN");
});

test("runtime proof identifies and hashes the Jsonnet model", () => {
  const result = runModel();

  assert.equal(result.runtime.engine, "go-jsonnet");
  assert.match(result.runtime.version, /Jsonnet|go-jsonnet/i);
  assert.match(result.runtime.modelSha256, /^[a-f0-9]{64}$/);
  assert.equal(result.runtime.modelPath, "model/main.jsonnet");
});

test("HTTP endpoints expose the UI, model, telemetry, and health", async () => {
  const [page, model, telemetry, health, missing] = await Promise.all([
    fetch(`${baseUrl}/`),
    fetch(
      `${baseUrl}/api/simulate?batches=4&spansPerBatch=2500&rejectionRateBasisPoints=1000`,
    ),
    fetch(`${baseUrl}/api/telemetry`),
    fetch(`${baseUrl}/healthz`),
    fetch(`${baseUrl}/missing`),
  ]);

  assert.equal(page.status, 200);
  assert.match(await page.text(), /200 OK/);

  const modelBody = await model.json();
  assert.equal(modelBody.actual.sentSpans, 10_000);
  assert.equal(modelBody.actual.rejectedSpans, 1_000);

  const telemetryBody = await telemetry.json();
  assert.equal(telemetryBody.model.actual.rejectedSpans, 24_000);

  const healthBody = await health.json();
  assert.equal(healthBody.ok, true);
  assert.equal(healthBody.lab, "otlp-partial-success-lab");
  assert.equal(missing.status, 404);
});
