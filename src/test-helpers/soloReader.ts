import { setTeamViewForTests } from "@/components/team/teamClient";

/** Standalone component tests bypass the shell's opening team request. */
export function soloReader() {
  setTeamViewForTests({ mode: "solo", me: null, members: [], methods: {
    approval: false, telegram: { available: false, botUsername: null }, passkey: { available: false },
  } });
}
