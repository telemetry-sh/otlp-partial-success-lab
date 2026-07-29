const elements = {
  form: document.querySelector("#controls"),
  batches: document.querySelector("#batches"),
  spans: document.querySelector("#spans-per-batch"),
  rejection: document.querySelector("#rejection-rate"),
  batchesOutput: document.querySelector("#batches-output"),
  spansOutput: document.querySelector("#spans-output"),
  rejectionOutput: document.querySelector("#rejection-output"),
  heroRejected: document.querySelector("#hero-rejected"),
  responseRejected: document.querySelector("#response-rejected"),
  actualDelivery: document.querySelector("#actual-delivery"),
  deliveryCaption: document.querySelector("#delivery-caption"),
  visibilityGap: document.querySelector("#visibility-gap"),
  runtimeVersion: document.querySelector("#runtime-version"),
  batchCount: document.querySelector("#batch-count"),
  sent: document.querySelector("#sent-spans"),
  accepted: document.querySelector("#accepted-spans"),
  rejected: document.querySelector("#rejected-spans"),
  acceptedBar: document.querySelector("#accepted-bar"),
  rejectedBar: document.querySelector("#rejected-bar"),
  brokenUnaccounted: document.querySelector("#broken-unaccounted"),
  awareRejected: document.querySelector("#aware-rejected"),
};

const integer = new Intl.NumberFormat("en-US");
const percent = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
});
let requestSequence = 0;
let debounceTimer;

function pct(basisPoints) {
  return `${percent.format(basisPoints / 100)}%`;
}

function query() {
  const params = new URLSearchParams({
    batches: elements.batches.value,
    spansPerBatch: elements.spans.value,
    rejectionRateBasisPoints: elements.rejection.value,
  });
  return params.toString();
}

function paint(model) {
  const { inputs, actual, response, summary, runtime } = model;
  const rejected = integer.format(actual.rejectedSpans);
  const accepted = integer.format(actual.acceptedSpans);
  const sent = integer.format(actual.sentSpans);

  elements.batches.value = inputs.batches;
  elements.spans.value = inputs.spansPerBatch;
  elements.rejection.value = inputs.rejectionRateBasisPoints;
  elements.batchesOutput.value = integer.format(inputs.batches);
  elements.spansOutput.value = integer.format(inputs.spansPerBatch);
  elements.rejectionOutput.value = pct(inputs.rejectionRateBasisPoints);

  elements.heroRejected.textContent =
    `${rejected} ${actual.rejectedSpans === 1 ? "span" : "spans"}`;
  elements.responseRejected.textContent =
    integer.format(actual.rejectedPerBatch);
  elements.actualDelivery.textContent = pct(actual.deliveryBasisPoints);
  elements.deliveryCaption.textContent = `${accepted} / ${sent} spans`;
  elements.visibilityGap.textContent = pct(summary.visibilityGapBasisPoints);
  elements.runtimeVersion.textContent = runtime.version;
  elements.batchCount.textContent =
    `${integer.format(inputs.batches)} × HTTP ${response.httpStatus}`;
  elements.sent.textContent = sent;
  elements.accepted.textContent = accepted;
  elements.rejected.textContent = rejected;
  elements.brokenUnaccounted.textContent = rejected;
  elements.awareRejected.textContent = rejected;

  const acceptedFraction = Math.max(
    8,
    Math.min(100, actual.deliveryBasisPoints / 100),
  );
  const rejectedFraction = Math.max(
    actual.rejectedSpans > 0 ? 8 : 0,
    Math.min(100, summary.visibilityGapBasisPoints / 100),
  );
  elements.acceptedBar.style.flexBasis = `${acceptedFraction}%`;
  elements.rejectedBar.style.flexBasis = `${rejectedFraction}%`;
  elements.rejectedBar.classList.toggle(
    "is-empty",
    actual.rejectedSpans === 0,
  );
}

function setLoading(loading) {
  elements.form.classList.toggle("is-loading", loading);
  elements.form.setAttribute("aria-busy", String(loading));
}

async function refresh() {
  const sequence = ++requestSequence;
  setLoading(true);
  try {
    const response = await fetch(`/api/simulate?${query()}`, {
      headers: { accept: "application/json" },
    });
    if (!response.ok) throw new Error(`model returned ${response.status}`);
    const model = await response.json();
    if (sequence === requestSequence) paint(model);
  } catch (error) {
    if (sequence === requestSequence) {
      elements.runtimeVersion.textContent = `model unavailable: ${error.message}`;
    }
  } finally {
    if (sequence === requestSequence) setLoading(false);
  }
}

function scheduleRefresh() {
  window.clearTimeout(debounceTimer);
  debounceTimer = window.setTimeout(refresh, 90);
}

elements.form.addEventListener("input", () => {
  elements.batchesOutput.value = integer.format(elements.batches.value);
  elements.spansOutput.value = integer.format(elements.spans.value);
  elements.rejectionOutput.value = pct(elements.rejection.value);
  scheduleRefresh();
});

refresh();
