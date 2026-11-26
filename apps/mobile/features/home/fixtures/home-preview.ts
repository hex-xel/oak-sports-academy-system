import { Colors } from "../../../constants/theme";

// Synthetic design-review fixtures only; never imported by operational Home.
/** Supported student states defined in high-fidelity mockup `home.png` */
export type HomeUiStateKey =
  | "newly_inactive"
  | "newly_active"
  | "newly_renew"
  | "newly_eval_ready"
  | "newly_eval_scheduled"
  | "newly_eval_waiting"
  | "exp_regular"
  | "exp_elite";

/** Configuration contract for a single visual state */
interface HomeStateConfig {
  label: string;
  belt: "White Belt" | "Yellow Belt";
  studentType: "Newly White Belt" | "Experienced Student";
  beltColor: string;
  hasRankStripe?: boolean;
  trainingPackage: {
    status: "inactive" | "active" | "completed";
    name?: string;
    frequency?: string;
    sessionsUsed?: number;
    sessionsTotal?: number;
  };
  nextSession?: {
    scheduled: boolean;
    date?: string;
    classType?: string;
    coach?: string;
  };
  modules: {
    step1: "in_progress" | "completed";
    step2: "locked" | "in_progress" | "completed";
    step3: "locked" | "ready" | "in_progress" | "completed";
  };
  evaluation?: {
    status: "none" | "scheduled" | "waiting_results";
    date?: string;
    coach?: string;
  };
  actionNeeded?: {
    type: "register" | "renew" | "eval_apply" | "none";
    title: string;
    description: string;
    buttonLabel: string;
  };
}

/**
 * State presets directly reproducing the 8 primary screen columns from `docs/design/mobile/high-fidelity/home.png`.
 */
export const HOME_PREVIEW_PRESETS: Record<HomeUiStateKey, HomeStateConfig> = {
  // 1. Newly White Belt — Inactive / Not enrolled
  newly_inactive: {
    label: "Newly · Inactive",
    belt: "White Belt",
    studentType: "Newly White Belt",
    beltColor: "#FFFFFF",
    hasRankStripe: true,
    trainingPackage: {
      status: "inactive",
    },
    nextSession: {
      scheduled: false,
    },
    modules: {
      step1: "in_progress",
      step2: "locked",
      step3: "locked",
    },
    actionNeeded: {
      type: "register",
      title: "Start Your Training",
      description: "Register for an official training package to begin your academy sessions.",
      buttonLabel: "Register Training →",
    },
  },

  // 2. Newly White Belt — Active training package & scheduled session
  newly_active: {
    label: "Newly · Active Training",
    belt: "White Belt",
    studentType: "Newly White Belt",
    beltColor: "#FFFFFF",
    hasRankStripe: true,
    trainingPackage: {
      status: "active",
      name: "Module 1 — White Belt",
      frequency: "Twice a week",
      sessionsUsed: 2,
      sessionsTotal: 10,
    },
    nextSession: {
      scheduled: true,
      date: "11 Nov 2026, 18:00–19:30",
      classType: "Group Class",
      coach: "Coach Peter",
    },
    modules: {
      step1: "in_progress",
      step2: "locked",
      step3: "locked",
    },
    actionNeeded: {
      type: "none",
      title: "",
      description: "",
      buttonLabel: "",
    },
  },

  // 3. Newly White Belt — Package Completed / Renew
  newly_renew: {
    label: "Newly · Renew Package",
    belt: "White Belt",
    studentType: "Newly White Belt",
    beltColor: "#FFFFFF",
    hasRankStripe: true,
    trainingPackage: {
      status: "completed",
      name: "Module 1 — White Belt",
      frequency: "Twice a week",
      sessionsUsed: 10,
      sessionsTotal: 10,
    },
    nextSession: {
      scheduled: false,
    },
    modules: {
      step1: "completed",
      step2: "in_progress",
      step3: "locked",
    },
    actionNeeded: {
      type: "renew",
      title: "Time to renew your package",
      description: "You've completed Module 1 training. Renew your package to proceed with Module 2.",
      buttonLabel: "Renew Training →",
    },
  },

  // 4. Newly White Belt — Modules Completed / Ready for Evaluation
  newly_eval_ready: {
    label: "Newly · Ready to Rank Up",
    belt: "White Belt",
    studentType: "Newly White Belt",
    beltColor: "#FFFFFF",
    hasRankStripe: true,
    trainingPackage: {
      status: "completed",
      name: "Module 2 — White Belt",
      frequency: "Twice a week",
      sessionsUsed: 10,
      sessionsTotal: 10,
    },
    nextSession: {
      scheduled: false,
    },
    modules: {
      step1: "completed",
      step2: "completed",
      step3: "ready",
    },
    actionNeeded: {
      type: "eval_apply",
      title: "Ready to rank up",
      description: "You've completed the required training! Apply for your promotion to Yellow Belt.",
      buttonLabel: "Apply for Belt Evaluation →",
    },
  },

  // 5. Newly White Belt — Evaluation Scheduled / Confirmed
  newly_eval_scheduled: {
    label: "Newly · Eval Scheduled",
    belt: "White Belt",
    studentType: "Newly White Belt",
    beltColor: "#FFFFFF",
    hasRankStripe: true,
    trainingPackage: {
      status: "completed",
      name: "Module 2 — White Belt",
      frequency: "Twice a week",
      sessionsUsed: 10,
      sessionsTotal: 10,
    },
    nextSession: {
      scheduled: false,
    },
    modules: {
      step1: "completed",
      step2: "completed",
      step3: "in_progress",
    },
    evaluation: {
      status: "scheduled",
      date: "Saturday, Nov 28, 2026 · 9:00 AM",
      coach: "Coach Peter",
    },
    actionNeeded: {
      type: "none",
      title: "",
      description: "",
      buttonLabel: "",
    },
  },

  // 6. Newly White Belt — Evaluation Done / Waiting for Result
  newly_eval_waiting: {
    label: "Newly · Waiting Result",
    belt: "White Belt",
    studentType: "Newly White Belt",
    beltColor: "#FFFFFF",
    hasRankStripe: true,
    trainingPackage: {
      status: "completed",
      name: "Module 2 — White Belt",
      frequency: "Twice a week",
      sessionsUsed: 10,
      sessionsTotal: 10,
    },
    nextSession: {
      scheduled: false,
    },
    modules: {
      step1: "completed",
      step2: "completed",
      step3: "in_progress",
    },
    evaluation: {
      status: "waiting_results",
    },
    actionNeeded: {
      type: "none",
      title: "",
      description: "",
      buttonLabel: "",
    },
  },

  // 7. Experienced Student — Yellow Belt / Regular Training
  exp_regular: {
    label: "Experienced · Regular",
    belt: "Yellow Belt",
    studentType: "Experienced Student",
    beltColor: Colors.brandGold,
    trainingPackage: {
      status: "active",
      name: "Regular Training",
      frequency: "3× a week",
      sessionsUsed: 4,
      sessionsTotal: 12,
    },
    nextSession: {
      scheduled: true,
      date: "12 Nov 2026, 17:30–19:00",
      classType: "Sparring & Forms",
      coach: "Coach Angela",
    },
    modules: {
      step1: "completed",
      step2: "in_progress",
      step3: "locked",
    },
    actionNeeded: {
      type: "none",
      title: "",
      description: "",
      buttonLabel: "",
    },
  },

  // 8. Experienced Student — Elite Training
  exp_elite: {
    label: "Experienced · Elite",
    belt: "Yellow Belt",
    studentType: "Experienced Student",
    beltColor: Colors.brandGold,
    trainingPackage: {
      status: "active",
      name: "Elite Competition Training",
      frequency: "Daily intensive",
      sessionsUsed: 8,
      sessionsTotal: 20,
    },
    nextSession: {
      scheduled: true,
      date: "13 Nov 2026, 06:30–08:30",
      classType: "National Prep Sparring",
      coach: "Head Coach Marco",
    },
    modules: {
      step1: "completed",
      step2: "in_progress",
      step3: "locked",
    },
    actionNeeded: {
      type: "none",
      title: "",
      description: "",
      buttonLabel: "",
    },
  },
};
