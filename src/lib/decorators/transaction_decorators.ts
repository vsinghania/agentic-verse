import type { TransactionManagerInterface } from '../../platform/transaction/transaction_interface.js';

export function Transactional<Receiver>(manager: (receiver: Receiver) => TransactionManagerInterface) {
  return function <Args extends unknown[], Result>(
    method: (this: Receiver, ...args: Args) => Promise<Result>,
    _context: ClassMethodDecoratorContext<Receiver, typeof method>,
  ) {
    return function (this: Receiver, ...args: Args): Promise<Result> {
      return manager(this).execute(() => method.apply(this, args));
    };
  };
}
