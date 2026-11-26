---
status: active
owner: project-team
milestone: academic-submission
---

# Recommended algorithm implementations

## CART decision tree

[Shared learner and classifier](../packages/shared/src/churn.ts) searches feature
thresholds using weighted Gini impurity reduction and produces an explainable binary
decision tree. Its inputs are consecutive unexcused absences and remaining sessions.
[The API service](../apps/api/src/modules/churn/churn.service.ts) derives assessments
from isolated synthetic histories and supports saving assessments and follow-ups.
The model uses twelve labeled synthetic examples; it is not validated for prediction
on real academy students.

The [standalone demonstration](../packages/shared/src/cart-demo.mjs) and
[console entry point](../apps/api/scripts/demo-cart-churn.mjs) also show training and
classification without connecting to a real participant database.

## Finite state machine lifecycle tracker

Lifecycle transitions are enforced across [registration submission](../apps/api/src/modules/registration/submission.service.ts),
[assessment decisions](../apps/api/src/modules/assessment/assessment.service.ts),
[enrollment processing](../apps/api/src/modules/enrollment/enrollment.service.ts)
and the [SQL migrations](../apps/api/prisma/migrations/).
These enforce prerequisites and authorized changes between application, trial,
assessment, approval and enrolled states. Approval does not itself activate a paid
enrollment; payment confirmation is a separate guarded event. Deadline and expiry
rules are enforced by supporting database and service logic.

This is a distributed state-transition implementation, not a claim that all
lifecycle logic lives in a single reusable FSM class.

## Magic-byte file signature and MIME validation

[The image validator](../apps/api/src/modules/documents/image-validation.ts) checks
JPEG/PNG signatures against MIME and filename extension declarations, validates
actual byte size and dimensions, and fully decodes and re-encodes accepted images.
Re-encoding removes source metadata. Private storage callers receive the sanitized
bytes, checksum and generated object name.

The fixed signature comparison is constant-time. The full pipeline also performs
work proportional to encoded bytes and decoded pixels; it is not wholly constant-time.
Format and decoding checks do not prove document authenticity or provide an antivirus
guarantee.
