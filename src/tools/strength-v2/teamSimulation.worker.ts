import { optimizeTeamBattle, type TeamSimulationInput, type TeamSimulationResult } from "./calculations/teamSimulation";

type WorkerRequest = { input: TeamSimulationInput };
type WorkerResponse =
  | { type: "result"; result: TeamSimulationResult }
  | { type: "error"; message: string };

type WorkerScope = {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage: (message: WorkerResponse) => void;
};

const scope = self as unknown as WorkerScope;

scope.onmessage = (event) => {
  try {
    scope.postMessage({ type: "result", result: optimizeTeamBattle(event.data.input) });
  } catch (error) {
    scope.postMessage({
      type: "error",
      message: error instanceof Error ? error.message : "疊分樂模擬失敗。",
    });
  }
};
