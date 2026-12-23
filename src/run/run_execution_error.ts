export class RunDeliveryRejected extends Error {
  constructor() {
    super('Task delivery is ineligible for this run');
    this.name = 'RunDeliveryRejected';
  }
}

export class RunOwnershipLost extends Error {
  constructor() {
    super('Run attempt no longer owns execution');
    this.name = 'RunOwnershipLost';
  }
}
