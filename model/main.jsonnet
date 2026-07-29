local clamp(value, minimum, maximum) =
  std.min(maximum, std.max(minimum, value));

local batches = clamp(std.parseInt(std.extVar('batches')), 1, 120);
local spansPerBatch =
  clamp(std.parseInt(std.extVar('spans_per_batch')), 100, 100000);
local rejectionRateBasisPoints =
  clamp(std.parseInt(std.extVar('rejection_rate_basis_points')), 0, 5000);
local rejectedPerBatch = std.floor(
  spansPerBatch * rejectionRateBasisPoints / 10000 + 0.5
);
local acceptedPerBatch = spansPerBatch - rejectedPerBatch;
local totalSent = batches * spansPerBatch;
local totalRejected = batches * rejectedPerBatch;
local totalAccepted = batches * acceptedPerBatch;
local actualDeliveryBasisPoints =
  if totalSent == 0 then 10000
  else std.floor(totalAccepted * 10000 / totalSent + 0.5);
local partialSuccess = totalRejected > 0;

{
  meta: {
    lab: 'otlp-partial-success-lab',
    model: 'jsonnet',
    protocol: 'OTLP/HTTP',
    responseSemantics: 'partial success is successful transport, not full acceptance',
  },
  inputs: {
    batches: batches,
    spansPerBatch: spansPerBatch,
    rejectionRateBasisPoints: rejectionRateBasisPoints,
  },
  response: {
    httpStatus: 200,
    contentType: 'application/json',
    partialSuccessPopulated: partialSuccess,
    partialSuccess: if partialSuccess then {
      rejectedSpans: rejectedPerBatch,
      errorMessage: 'span policy rejected records with an unsupported schema revision',
    } else null,
    retryAllowed: false,
  },
  actual: {
    sentSpans: totalSent,
    acceptedSpans: totalAccepted,
    rejectedSpans: totalRejected,
    acceptedPerBatch: acceptedPerBatch,
    rejectedPerBatch: rejectedPerBatch,
    deliveryBasisPoints: actualDeliveryBasisPoints,
    permanentlyDroppedSpans: totalRejected,
  },
  monitors: [
    {
      id: 'status-only',
      label: 'Status-only monitor',
      inspectedResponseBody: false,
      successfulRequests: batches,
      failedRequests: 0,
      apparentRequestSuccessBasisPoints: 10000,
      observedAcceptedSpans: totalSent,
      observedRejectedSpans: 0,
      unaccountedSpans: totalRejected,
      verdict: if partialSuccess then
        'green transport, invisible loss'
      else
        'full success',
    },
    {
      id: 'partial-aware',
      label: 'Partial-success-aware monitor',
      inspectedResponseBody: true,
      successfulRequests: batches,
      failedRequests: 0,
      apparentRequestSuccessBasisPoints: 10000,
      observedAcceptedSpans: totalAccepted,
      observedRejectedSpans: totalRejected,
      unaccountedSpans: 0,
      verdict: if partialSuccess then
        'transport succeeded; payload partially rejected'
      else
        'full success',
    },
  ],
  summary: {
    requestSuccessBasisPoints: 10000,
    actualDeliveryBasisPoints: actualDeliveryBasisPoints,
    visibilityGapBasisPoints: 10000 - actualDeliveryBasisPoints,
    partialSuccessResponses: if partialSuccess then batches else 0,
    unaccountedSpansStatusOnly: totalRejected,
  },
  finding: if partialSuccess then
    'HTTP 200 acknowledges the export request, while partial_success reports spans that were not accepted and must not be retried.'
  else
    'The receiver accepted every span and correctly omitted partial_success.',
}
