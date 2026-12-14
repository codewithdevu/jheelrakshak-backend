import { ComplaintPriority } from "../models/Complaint.js";

export interface PriorityRuleResult {
  priority: ComplaintPriority;
  reason: string;
}

const DEFAULT_PRIORITY_RULES: Record<string, PriorityRuleResult> = {
  "Sewage Overflow": {
    priority: "high",
    reason: "Rule-based: Sewage Overflow poses immediate water contamination risk",
  },
  "Water Pollution": {
    priority: "high",
    reason: "Rule-based: Water Pollution directly impacts lake ecosystem",
  },
  "Garbage Dumping": {
    priority: "medium",
    reason: "Rule-based: Garbage Dumping requires scheduled municipal cleanup",
  },
  "Illegal Encroachment": {
    priority: "medium",
    reason: "Rule-based: Illegal Encroachment requires ward inspection",
  },
  "Drainage Problem": {
    priority: "medium",
    reason: "Rule-based: Drainage Problem can lead to lake runoff",
  },
  "Plastic Waste": {
    priority: "low",
    reason: "Rule-based: Plastic Waste queued for routine collection",
  },
  "Other Environmental Issues": {
    priority: "low",
    reason: "Rule-based: General civic environmental issue",
  },
};

export function calculateComplaintPriority(
  category: string,
  customRules?: Record<string, PriorityRuleResult>
): PriorityRuleResult {
  const rules = customRules ?? DEFAULT_PRIORITY_RULES;
  return (
    rules[category] ?? {
      priority: "low",
      reason: "Rule-based: Default priority for uncategorized issue",
    }
  );
}
