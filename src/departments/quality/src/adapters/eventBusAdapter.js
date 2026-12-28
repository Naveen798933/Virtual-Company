/**
 * EventBusAdapter
 * Non-invasive bridge forwarding Quality Department events into Synapse's existing EventBus
 * (or any compatible emitter exposing `publish(type, payload)` or `emit(type, payload)`).
 */
export class EventBusAdapter {
  constructor(eventBus = null) {
    this.eventBus = eventBus;
    this.history = [];
  }

  emit(eventType, payload = {}) {
    const entry = {
      type: eventType,
      payload: {
        ...payload,
        department: 'QUALITY_AND_SECURITY'
      },
      timestamp: new Date().toISOString()
    };
    this.history.push(entry);
    if (this.history.length > 500) this.history.shift();

    if (!this.eventBus) return;
    if (typeof this.eventBus.publish === 'function') {
      this.eventBus.publish(eventType, entry.payload);
    } else if (typeof this.eventBus.emit === 'function') {
      this.eventBus.emit(eventType, entry.payload);
    }
  }

  getHistory(limit = 50) {
    return this.history.slice(-limit);
  }
}
