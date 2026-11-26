import type { FreeTrialAssessmentResult } from "@shared/index";

const skills = [
  ["basicTechniques", "Basic Techniques"],
  ["balanceAndCoordination", "Balance and Coordination"],
  ["flexibility", "Flexibility"],
  ["focusAndDiscipline", "Focus and Discipline"],
  ["physicalEndurance", "Physical Endurance"],
] as const;

const ratingLabels = ["Needs Significant Improvement", "Needs Improvement", "Satisfactory", "Good", "Excellent"];
const recommendations = {
  MODULE_1_TO_3: "Modules 1–3, starting with Module 1",
  REGULAR_TRAINING: "Regular Training (Group Class)",
  ELITE_TRAINING: "Elite Training (One-on-One Private Coaching)",
} as const;

/** Reads the validated Free Trial assessment form into the Admin decision payload. */
export function readFreeTrialFeedback(form: HTMLFormElement): FreeTrialAssessmentResult | null {
  const data = new FormData(form);
  const ratings = Object.fromEntries(skills.map(([key]) => [key, Number(data.get(key))]));
  const needsImprovement = String(data.get("needsImprovement") ?? "").trim();
  const recommendedTraining = String(data.get("recommendedTraining") ?? "");
  if (Object.values(ratings).some(score => !Number.isInteger(score) || score < 1 || score > 5) ||
    !needsImprovement || !Object.prototype.hasOwnProperty.call(recommendations, recommendedTraining)) return null;
  return { ...ratings, needsImprovement, recommendedTraining } as FreeTrialAssessmentResult;
}

/** Renders the result inputs in the existing Admin form style. */
export function FreeTrialFeedbackFields({ whiteBelt }: { whiteBelt: boolean }) {
  return <fieldset className="trial-assessment-feedback">
    <legend>Strengths ratings</legend>
    <div className="trial-assessment-ratings">
      {skills.map(([key, label]) => <label key={key}>{label}
        <select name={key} defaultValue="" required>
          <option value="">Select rating</option>
          {ratingLabels.map((rating, index) => <option key={rating} value={index + 1}>{index + 1} — {rating}</option>)}
        </select>
      </label>)}
    </div>
    <label>Needs Improvement
      <textarea name="needsImprovement" rows={4} maxLength={1500} required />
    </label>
    <label>Recommended Training
      <select name="recommendedTraining" defaultValue={whiteBelt ? "MODULE_1_TO_3" : ""} required>
        {whiteBelt ? <option value="MODULE_1_TO_3">{recommendations.MODULE_1_TO_3}</option> : <>
          <option value="">Select training</option>
          <option value="REGULAR_TRAINING">{recommendations.REGULAR_TRAINING}</option>
          <option value="ELITE_TRAINING">{recommendations.ELITE_TRAINING}</option>
        </>}
      </select>
    </label>
  </fieldset>;
}

/** Displays the same result for confirmation and reopened Admin records. */
export function FreeTrialFeedbackSummary({ result }: { result: FreeTrialAssessmentResult }) {
  return <dl>
    {skills.map(([key, label]) => <div key={key}><dt>{label}</dt>
      <dd>{result[key]} / 5 — {ratingLabels[result[key] - 1]}</dd></div>)}
    <div><dt>Needs Improvement</dt><dd>{result.needsImprovement}</dd></div>
    <div><dt>Recommended Training</dt><dd>{recommendations[result.recommendedTraining]}</dd></div>
  </dl>;
}
