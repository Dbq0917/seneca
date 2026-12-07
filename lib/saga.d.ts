export type SagaStepStatus = 'pending' | 'executing' | 'succeeded' | 'failed' | 'skipped';
export type SagaCompensationStatus = 'not_required' | 'pending' | 'executing' | 'succeeded' | 'failed' | 'skipped';
export type SagaRunStatus = 'completed' | 'failed' | 'rolled_back' | 'rollback_failed';
/** A JSON-friendly description of an error carried in a saga report. */
export interface SagaErrorInfo {
    name: string;
    message: string;
    code?: string;
    package?: string;
    seneca?: boolean;
    details?: Record<string, any>;
    stack?: string;
}
export interface SagaCompensationReport {
    status: SagaCompensationStatus;
    attempts: number;
    startedAt?: string;
    finishedAt?: string;
    duration?: number;
    /** Canonical description of the compensation message sent through the registry. */
    pattern?: string;
    /** Result returned by the compensation action/function. */
    result?: any;
    /** The original compensation error object (in-memory; see `errorDetail`). */
    error?: any;
    errorDetail?: SagaErrorInfo;
    /** Why the compensation was skipped, e.g. `not_defined`. */
    reason?: string;
}
export interface SagaStepReport {
    index: number;
    name: string;
    status: SagaStepStatus;
    startedAt?: string;
    finishedAt?: string;
    duration?: number;
    /** Description of the forward message actually sent to the action registry. */
    pattern?: string;
    /** The result returned by the forward action. */
    result?: any;
    /** The original forward error object for a failed step. */
    error?: any;
    errorDetail?: SagaErrorInfo;
    compensation: SagaCompensationReport;
}
export interface SagaRollbackFailure {
    index: number;
    name: string;
    errorDetail: SagaErrorInfo;
}
export interface SagaRollbackSkipped {
    index: number;
    name: string;
    reason: string;
}
export interface SagaRollbackReport {
    status: 'none' | 'completed' | 'failed';
    /** Step names in the order compensations were attempted (reverse order). */
    order: string[];
    /** Names whose compensation resolved successfully. */
    compensated: string[];
    /** Steps without a compensation definition. */
    skipped: SagaRollbackSkipped[];
    /** Compensation errors; rollback continued after each of these. */
    failed: SagaRollbackFailure[];
}
export interface SagaFailure {
    index: number;
    name: string;
    errorDetail: SagaErrorInfo;
}
/** The full, per-run outcome of a saga. Always returned (never replaced by a bare failure). */
export interface SagaReport<TData = any> {
    sagaId: string;
    name?: string | null;
    /** True exactly when every forward step succeeded. */
    ok: boolean;
    status: SagaRunStatus;
    /** One record per table entry, in table order, including steps that never ran. */
    steps: SagaStepReport[];
    /** The original forward error that triggered the rollback, if any. */
    error?: any;
    errorDetail?: SagaErrorInfo;
    failure?: SagaFailure | null;
    rollback: SagaRollbackReport;
    startedAt: string;
    finishedAt?: string;
    duration?: number;
    /** The shared `options.data` payload, echoed for correlation when provided. */
    data?: TData;
}
/** A Seneca pattern string (Jsonic) or a message/pattern object. */
export type SagaMessage = string | Record<string, any>;
/** Context handed to dynamic message builders and compensation functions. */
export interface SagaContext<TData = any> {
    sagaId: string;
    index: number;
    name: string;
    /** The shared `options.data` value. */
    data: TData;
    /** Results of succeeded forward steps, keyed by step name. */
    results: Record<string, any>;
    /** The Seneca instance (or delegate) the saga is running on. */
    seneca: any;
}
/** Builds the forward message from the results of earlier steps. */
export type SagaMessageBuilder<TData = any> = (ctx: SagaContext<TData>) => SagaMessage | Promise<SagaMessage>;
/**
 * A compensation is either a message sent through the action registry, or a
 * function that performs the undo directly; its return value is recorded as
 * the compensation result. To send a registry message from a function
 * compensation, call `ctx.seneca.post(...)` yourself.
 */
export type SagaCompensationSpec<TData = any> = SagaMessage | ((ctx: SagaContext<TData> & {
    result?: any;
    error?: any;
}) => any | Promise<any>);
/** One entry of the step table. */
export interface SagaStepSpec<TData = any> {
    /** Unique step label used in the report and `results` map. Defaults to `step_<index>`. */
    name?: string;
    /** Forward message sent via `seneca.post`. Any action registered the usual way works. */
    act?: SagaMessage;
    /** Alias of `act`. */
    pattern?: SagaMessage;
    /** Extra message properties merged into the forward message. */
    msg?: Record<string, any>;
    /** Dynamically build the forward message (may read earlier `ctx.results`). */
    run?: SagaMessageBuilder<TData>;
    /** Undo action: a registry message or a compensation function. */
    compensate?: SagaCompensationSpec<TData>;
    /** Alias of `compensate`. */
    undo?: SagaCompensationSpec<TData>;
}
export interface SagaOptions<TData = any> {
    /** Shared payload available to every builder/compensation and echoed in the report. */
    data?: TData;
    /** Optional human-readable name for the saga run. */
    name?: string;
    /** Override the generated saga id. */
    id?: string;
    /**
     * When true, a failed saga rejects with a Seneca `saga_failed` /
     * `saga_rollback_failed` error that carries the full report on `err.report`.
     * Defaults to false: `saga()` resolves with the report in every case so the
     * caller always gets the step-by-step outcome and the original error.
     */
    throw?: boolean;
}
/** Normalize any thrown value into a serializable error description. */
export declare function describe_saga_error(err: any): SagaErrorInfo;
/**
 * Run a compensating step table on the given Seneca instance (or delegate).
 * Resolves with a {@link SagaReport}; it does not reject for business
 * failures unless `options.throw` is set.
 */
export declare function run_saga<TData = any>(instance: any, raw_steps: SagaStepSpec<TData>[], options?: SagaOptions<TData>): Promise<SagaReport<TData>>;
/** Instance method: `seneca.saga(steps, options)`. `this` is the instance/delegate. */
export declare function saga_api<TData = any>(this: any, steps: SagaStepSpec<TData>[], options?: SagaOptions<TData>): Promise<SagaReport<TData>>;
export declare const Saga: {
    run: typeof run_saga;
    api: typeof saga_api;
    describe_error: typeof describe_saga_error;
};
export default Saga;
