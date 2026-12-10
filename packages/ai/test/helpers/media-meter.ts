import { AuthGatewayDrainMeter } from "@oh-my-pi/pi-ai/auth-gateway";
import type { CredentialBinding } from "@oh-my-pi/pi-ai/auth/types";

export function mediaMeterFixture() {
	let now = 1_000;
	const meter = new AuthGatewayDrainMeter({ now: () => now, sample: async () => null });
	return {
		meter,
		tick: () => {
			now += 1_000;
		},
		read(binding: CredentialBinding, usedFraction: number) {
			const { provider } = binding;
			meter.observe({
				at: now,
				binding,
				source: "report",
				report: {
					provider,
					fetchedAt: now,
					limits: [
						{
							id: "quota",
							label: "Quota",
							scope: { provider, shared: true },
							amount: { unit: "percent", usedFraction },
						},
					],
				},
			});
			return meter.report([binding]).accounts[0]?.windows[0];
		},
	};
}
