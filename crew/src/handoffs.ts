import { agent, createOmega } from "@future-agi/omega-sdk";
import type { ModelProvider, OmegaApp } from "@future-agi/omega-core";

function agentsForModel(model: string) {
  return [
    agent({
      id: "scout",
      name: "Scout",
      instructions:
        "Route this approved SonarQube issue to fixer using omega_handoff. Put only its issue key in the reason. Do not answer or invent issue details.",
      model,
      tools: [],
      handoffs: ["fixer", "reporter"]
    }),
    agent({
      id: "fixer",
      name: "Fixer",
      instructions:
        "Acknowledge the routed issue by handing it to reviewer with omega_handoff. Put only its issue key in the reason.",
      model,
      tools: [],
      handoffs: ["reviewer"]
    }),
    agent({
      id: "reviewer",
      name: "Reviewer",
      instructions:
        "Hand the completed review result to reporter with omega_handoff. Put only its issue key in the reason.",
      model,
      tools: [],
      handoffs: ["reporter"]
    }),
    agent({
      id: "reporter",
      name: "Reporter",
      instructions: "Acknowledge the handoff and provide no additional work.",
      model,
      tools: []
    })
  ];
}

export function createCrewApp(provider: ModelProvider): OmegaApp {
  return createOmega({ providers: [provider], agents: agentsForModel(provider.id) });
}

export async function handoff(
  app: OmegaApp,
  from: string,
  to: string,
  context: unknown
): Promise<void> {
  const result = await app.run(from, JSON.stringify(context), { maxHandoffs: 1 });
  const chain = result.metadata?.handoffChain;
  if (
    !Array.isArray(chain) ||
    chain[0] !== from ||
    chain[1] !== to ||
    result.metadata?.handoffBlocked !== undefined
  ) {
    throw new Error(`Omega handoff from ${from} to ${to} did not complete.`);
  }
}
