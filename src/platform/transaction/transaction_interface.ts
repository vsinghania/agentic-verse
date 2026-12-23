export interface TransactionManagerInterface {
  execute<Result>(operation: () => Promise<Result>): Promise<Result>;
}

export interface TransactionDriverInterface<Connection> {
  getConnection(): Connection;
  transaction<Result>(operation: (connection: Connection) => Promise<Result>): Promise<Result>;
}

export interface ConnectionProviderInterface<Connection> {
  getConnection(): Connection;
  requireTransaction(): Connection;
}
