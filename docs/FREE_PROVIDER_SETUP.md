# Additional free inference adapters

These adapters are disabled by default. The department pipeline never accepts simulated or truncated replies.

- Cloudflare: verify the account uses Workers Free (not Workers Paid, not Gateway credits). Configure the account ID and a Workers AI token in Render secrets; set CLOUDFLARE_AI_FREE_PLAN_VERIFIED=true only after verification. The adapter uses only GLM-4.7-Flash, a fixed Workers AI model, and caps its local usage at 40 requests per rolling day and 5/minute. Cloudflare enforces the shared neuron allocation. Disable the adapter before changing billing plans. No third-party Gateway models.
- Pollinations: use a Quest-only secret key with no access to Paid credit. Select an exact official free text model from the authenticated catalog; set POLLINATIONS_FREE_MODEL and POLLINATIONS_QUEST_ONLY_VERIFIED=true only after credential and eligible balance verification. The adapter checks the free catalog before each inference, never requests paid safety extras, and pauses on 429. Free model availability/prices can change. Do not enable paid credit or auto recharge.
- Ollama: on the machine running Synapse, install Ollama from its official distribution and run `ollama pull qwen2.5-coder:7b`. Start the local server and set OLLAMA_LOCAL_ENABLED=true. The endpoint is hard-coded to loopback, no public tunnel or arbitrary remote URL. Render cannot reach a user's laptop loopback.
- AI Horde is not connected to private projects: volunteer-operated workers are not an appropriate automatic fallback for confidential code. Evaluate it separately with synthetic public prompts only.
- Gemini in the department gateway remains opt-in only after its billing-free project is independently verified.

First run a disposable canary that uses a tiny JSON prompt. Confirm response completion, valid JSON, actual usage and zero charge in the provider dashboard. Only then run the full independent QA gates. If no verified provider responds, the build pauses without deployment.
