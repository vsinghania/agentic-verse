export class RunDeliveryRejected extends Error {
  constructor(options?: ErrorOptions) {
    super('Task delivery is ineligible for this run', options);
    this.name = 'RunDeliveryRejected';
  }
}

export class RunOwnershipLost extends Error {
  constructor() {
    super('Run attempt no longer owns execution');
    this.name = 'RunOwnershipLost';
  }
}
