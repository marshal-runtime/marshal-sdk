// The kit contributes an agent only: its two operations (marshal.bots.memory.list and apply) belong to the bot host's own provider.
module.exports = { activate: () => ({ capabilityProviders: [] }) };
