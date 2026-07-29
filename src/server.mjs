import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MODEL_PATH = join(ROOT, "model", "main.jsonnet");
const PUBLIC_PATH = join(ROOT, "public");
const LOCAL_JSONNET = join(ROOT, ".tools", "jsonnet");
const DEFAULTS = Object.freeze({
  batches: 30,
  spansPerBatch: 10_000,
  rejectionRateBasisPoints: 800,
});
const FIXED_TIME_UNIX_NANO = "1785283200000000000";

let runtimeCache;

function finiteInteger(value, fallback) {
  if (value === null || value === undefined || value === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : fallback;
}

function normalizedInputs(raw = {}) {
  return {
    batches: finiteInteger(raw.batches, DEFAULTS.batches),
    spansPerBatch: finiteInteger(
      raw.spansPerBatch ?? raw.spans_per_batch,
      DEFAULTS.spansPerBatch,
    ),
    rejectionRateBasisPoints: finiteInteger(
      raw.rejectionRateBasisPoints ?? raw.rejection_rate_basis_points,
      DEFAULTS.rejectionRateBasisPoints,
    ),
  };
}

function findJsonnet() {
  const candidates = [
    process.env.JSONNET_BIN,
    LOCAL_JSONNET,
    "jsonnet",
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (candidate.includes("/") && !existsSync(candidate)) continue;
    const probe = spawnSync(candidate, ["--version"], { encoding: "utf8" });
    if (probe.status === 0) return candidate;
  }

  throw new Error(
    "Jsonnet runtime not found. Run `make tools` or set JSONNET_BIN.",
  );
}

function runtimeProof(jsonnetBin) {
  if (runtimeCache?.bin === jsonnetBin) return runtimeCache.value;

  const versionResult = spawnSync(jsonnetBin, ["--version"], {
    encoding: "utf8",
  });
  if (versionResult.status !== 0) {
    throw new Error(versionResult.stderr || "Unable to read Jsonnet version.");
  }

  const version = `${versionResult.stdout}${versionResult.stderr}`.trim();
  const value = {
    engine: "go-jsonnet",
    version,
    platform: `${process.platform}/${process.arch}`,
    modelPath: "model/main.jsonnet",
    modelSha256: createHash("sha256")
      .update(readFileSync(MODEL_PATH))
      .digest("hex"),
  };
  runtimeCache = { bin: jsonnetBin, value };
  return value;
}

export function runModel(raw = {}) {
  const input = normalizedInputs(raw);
  const jsonnetBin = findJsonnet();
  const args = [
    "--ext-str",
    `batches=${input.batches}`,
    "--ext-str",
    `spans_per_batch=${input.spansPerBatch}`,
    "--ext-str",
    `rejection_rate_basis_points=${input.rejectionRateBasisPoints}`,
    MODEL_PATH,
  ];
  const result = spawnSync(jsonnetBin, args, {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  });

  if (result.status !== 0) {
    throw new Error(result.stderr || "Jsonnet model evaluation failed.");
  }

  const model = JSON.parse(result.stdout);
  model.runtime = runtimeProof(jsonnetBin);
  return model;
}

function attribute(key, value) {
  let wrapped;
  if (typeof value === "boolean") wrapped = { boolValue: value };
  else if (typeof value === "number" && Number.isInteger(value)) {
    wrapped = { intValue: String(value) };
  } else if (typeof value === "number") wrapped = { doubleValue: value };
  else wrapped = { stringValue: String(value) };
  return { key, value: wrapped };
}

function resourceAttributes(model) {
  return [
    attribute("service.name", "checkout-telemetry-exporter"),
    attribute("service.version", "2026.7.0"),
    attribute("deployment.environment.name", "lab"),
    attribute("telemetry.sdk.language", "jsonnet"),
    attribute("lab.name", model.meta.lab),
  ];
}

function sumMetric(name, description, points) {
  return {
    name,
    description,
    unit: "{span}",
    sum: {
      aggregationTemporality: 2,
      isMonotonic: true,
      dataPoints: points,
    },
  };
}

function gaugeMetric(name, description, unit, points) {
  return {
    name,
    description,
    unit,
    gauge: { dataPoints: points },
  };
}

function intPoint(value, attrs = []) {
  return {
    attributes: attrs,
    timeUnixNano: FIXED_TIME_UNIX_NANO,
    asInt: String(value),
  };
}

function doublePoint(value, attrs = []) {
  return {
    attributes: attrs,
    timeUnixNano: FIXED_TIME_UNIX_NANO,
    asDouble: value,
  };
}

function metricPayload(model) {
  const acceptedAttrs = [
    attribute("otel.component.type", "exporter"),
    attribute("otel.component.name", "otlp_http"),
  ];
  const rejectedAttrs = [
    ...acceptedAttrs,
    attribute("error.type", "rejected"),
  ];

  const metrics = [
    sumMetric(
      "otel.sdk.exporter.span.exported",
      "Spans whose export operation finished, split by outcome.",
      [
        intPoint(model.actual.acceptedSpans, acceptedAttrs),
        intPoint(model.actual.rejectedSpans, rejectedAttrs),
      ],
    ),
    sumMetric(
      "lab.otlp.export.request.count",
      "OTLP export requests by HTTP outcome.",
      [
        intPoint(model.inputs.batches, [
          attribute("http.response.status_code", 200),
          attribute("transport.outcome", "success"),
        ]),
      ],
    ),
    sumMetric(
      "lab.otlp.partial_success.response.count",
      "Successful OTLP responses containing partial_success.",
      [
        intPoint(model.summary.partialSuccessResponses, [
          attribute("signal", "traces"),
        ]),
      ],
    ),
    sumMetric(
      "lab.otlp.span.sent",
      "Spans submitted to the OTLP receiver.",
      [intPoint(model.actual.sentSpans)],
    ),
    sumMetric(
      "lab.otlp.span.accepted",
      "Spans accepted by the OTLP receiver.",
      [intPoint(model.actual.acceptedSpans)],
    ),
    sumMetric(
      "lab.otlp.span.rejected",
      "Spans rejected within otherwise successful OTLP requests.",
      [
        intPoint(model.actual.rejectedSpans, [
          attribute("rejection.reason", "unsupported_schema_revision"),
        ]),
      ],
    ),
    gaugeMetric(
      "lab.otlp.delivery.ratio",
      "Accepted spans divided by sent spans.",
      "1",
      [doublePoint(model.actual.deliveryBasisPoints / 10_000)],
    ),
    gaugeMetric(
      "lab.otlp.visibility.gap",
      "Difference between request success and actual span delivery.",
      "1",
      [doublePoint(model.summary.visibilityGapBasisPoints / 10_000)],
    ),
  ];

  return {
    resourceMetrics: [
      {
        resource: { attributes: resourceAttributes(model) },
        scopeMetrics: [
          {
            scope: {
              name: "telemetry.sh/otlp-partial-success-lab",
              version: "1.0.0",
            },
            metrics,
          },
        ],
      },
    ],
  };
}

function span(traceId, spanId, strategy, model, inspected) {
  const events = inspected && model.response.partialSuccessPopulated
    ? [
        {
          timeUnixNano: FIXED_TIME_UNIX_NANO,
          name: "otlp.partial_success",
          attributes: [
            attribute(
              "otlp.partial_success.rejected_spans",
              model.actual.rejectedPerBatch,
            ),
            attribute(
              "error.message",
              model.response.partialSuccess.errorMessage,
            ),
          ],
        },
      ]
    : [];

  return {
    traceId,
    spanId,
    name: "POST /v1/traces",
    kind: 3,
    startTimeUnixNano: "1785283199900000000",
    endTimeUnixNano: FIXED_TIME_UNIX_NANO,
    attributes: [
      attribute("lab.monitor.strategy", strategy),
      attribute("http.request.method", "POST"),
      attribute("http.response.status_code", 200),
      attribute("server.address", "collector"),
      attribute("server.port", 4318),
      attribute("otlp.spans.sent", model.inputs.spansPerBatch),
      attribute("otlp.response.body_inspected", inspected),
      attribute(
        "otlp.spans.rejected.observed",
        inspected ? model.actual.rejectedPerBatch : 0,
      ),
    ],
    events,
    status: { code: 1 },
  };
}

function tracePayload(model) {
  return {
    resourceSpans: [
      {
        resource: { attributes: resourceAttributes(model) },
        scopeSpans: [
          {
            scope: {
              name: "telemetry.sh/otlp-response-monitor",
              version: "1.0.0",
            },
            spans: [
              span(
                "11111111111111111111111111111111",
                "1111111111111111",
                "status-only",
                model,
                false,
              ),
              span(
                "22222222222222222222222222222222",
                "2222222222222222",
                "partial-aware",
                model,
                true,
              ),
            ],
          },
        ],
      },
    ],
  };
}

function logRecord(severityNumber, severityText, body, attrs) {
  return {
    timeUnixNano: FIXED_TIME_UNIX_NANO,
    observedTimeUnixNano: FIXED_TIME_UNIX_NANO,
    severityNumber,
    severityText,
    body: { stringValue: body },
    attributes: attrs,
  };
}

function logPayload(model) {
  const records = [
    logRecord(
      9,
      "INFO",
      "OTLP export request completed with HTTP 200",
      [
        attribute("lab.monitor.strategy", "status-only"),
        attribute("http.response.status_code", 200),
        attribute("observed.rejected_spans", 0),
      ],
    ),
  ];

  if (model.response.partialSuccessPopulated) {
    records.push(
      logRecord(
        13,
        "WARN",
        "OTLP receiver partially rejected a successful trace export",
        [
          attribute("lab.monitor.strategy", "partial-aware"),
          attribute("http.response.status_code", 200),
          attribute(
            "otlp.partial_success.rejected_spans",
            model.actual.rejectedPerBatch,
          ),
          attribute("retry.allowed", false),
          attribute(
            "error.message",
            model.response.partialSuccess.errorMessage,
          ),
        ],
      ),
    );
  }

  return {
    resourceLogs: [
      {
        resource: { attributes: resourceAttributes(model) },
        scopeLogs: [
          {
            scope: {
              name: "telemetry.sh/otlp-response-monitor",
              version: "1.0.0",
            },
            logRecords: records,
          },
        ],
      },
    ],
  };
}

export function buildTelemetry(raw = {}) {
  const model = runModel(raw);
  return {
    generatedAt: "2026-07-29T00:00:00.000Z",
    model,
    metrics: metricPayload(model),
    traces: tracePayload(model),
    logs: logPayload(model),
  };
}

function inputsFromSearch(searchParams) {
  return {
    batches: searchParams.get("batches"),
    spansPerBatch: searchParams.get("spansPerBatch"),
    rejectionRateBasisPoints: searchParams.get(
      "rejectionRateBasisPoints",
    ),
  };
}

function sendJson(response, status, value) {
  const body = `${JSON.stringify(value, null, 2)}\n`;
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(body);
}

function sendFile(response, path) {
  const types = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".svg": "image/svg+xml",
  };
  const body = readFileSync(path);
  response.writeHead(200, {
    "content-type": types[extname(path)] || "application/octet-stream",
    "content-length": body.length,
    "cache-control": "no-cache",
    "x-content-type-options": "nosniff",
    "content-security-policy":
      "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'",
  });
  response.end(body);
}

export function createServer() {
  return createHttpServer((request, response) => {
    try {
      const url = new URL(request.url, "http://localhost");
      if (request.method !== "GET") {
        sendJson(response, 405, { error: "method_not_allowed" });
        return;
      }

      if (url.pathname === "/healthz") {
        const model = runModel();
        sendJson(response, 200, {
          ok: true,
          lab: model.meta.lab,
          runtime: model.runtime,
        });
        return;
      }

      if (url.pathname === "/api/simulate") {
        sendJson(response, 200, runModel(inputsFromSearch(url.searchParams)));
        return;
      }

      if (url.pathname === "/api/telemetry") {
        sendJson(
          response,
          200,
          buildTelemetry(inputsFromSearch(url.searchParams)),
        );
        return;
      }

      const staticFiles = {
        "/": "index.html",
        "/index.html": "index.html",
        "/app.js": "app.js",
        "/styles.css": "styles.css",
      };
      const file = staticFiles[url.pathname];
      if (!file) {
        sendJson(response, 404, { error: "not_found" });
        return;
      }
      sendFile(response, join(PUBLIC_PATH, file));
    } catch (error) {
      sendJson(response, 500, {
        error: "lab_failure",
        message: error.message,
      });
    }
  });
}

function cliInputs(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index + 1];
    if (argv[index] === "--batches") result.batches = value;
    if (argv[index] === "--spans-per-batch") result.spansPerBatch = value;
    if (argv[index] === "--rejection-rate-basis-points") {
      result.rejectionRateBasisPoints = value;
    }
  }
  return result;
}

async function main() {
  const command = process.argv[2] || "serve";
  const input = cliInputs(process.argv.slice(3));

  if (command === "simulate") {
    process.stdout.write(`${JSON.stringify(runModel(input), null, 2)}\n`);
    return;
  }
  if (command === "telemetry") {
    process.stdout.write(`${JSON.stringify(buildTelemetry(input), null, 2)}\n`);
    return;
  }
  if (command === "validate") {
    const result = runModel();
    if (
      result.meta.lab !== "otlp-partial-success-lab" ||
      result.actual.sentSpans <= 0
    ) {
      throw new Error("Jsonnet model returned an invalid result.");
    }
    process.stdout.write(
      `Jsonnet model valid: ${result.runtime.version}; ` +
        `${result.actual.rejectedSpans} rejected spans\n`,
    );
    return;
  }
  if (command !== "serve") {
    throw new Error(`Unknown command: ${command}`);
  }

  const port = finiteInteger(process.env.PORT, 8080);
  const server = createServer();
  server.listen(port, "0.0.0.0", () => {
    process.stdout.write(
      `otlp-partial-success-lab listening on http://0.0.0.0:${port}\n`,
    );
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error.stack || error.message}\n`);
    process.exitCode = 1;
  });
}
