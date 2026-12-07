/* Copyright © 2026 Richard Rodger and other contributors, MIT License. */
'use strict';
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.Saga = void 0;
exports.describe_saga_error = describe_saga_error;
exports.run_saga = run_saga;
exports.saga_api = saga_api;
const nid_1 = __importDefault(require("nid"));
const common_1 = require("./common");
function now_iso() {
    return new Date().toISOString();
}
function is_message(value) {
    return ('string' === typeof value ||
        (null != value && 'object' === typeof value && !Array.isArray(value)));
}
function describe_message(message) {
    if ('string' === typeof message) {
        return message;
    }
    try {
        return (0, common_1.jsonic_stringify)(message);
    }
    catch {
        return String(message);
    }
}
/** Normalize any thrown value into a serializable error description. */
function describe_saga_error(err) {
    if (null == err) {
        return { name: 'Error', message: String(err) };
    }
    const info = {
        name: err.name || 'Error',
        message: err.message || String(err),
    };
    if (null != err.code) {
        info.code = String(err.code);
    }
    if (null != err.package) {
        info.package = err.package;
    }
    if (true === err.seneca) {
        info.seneca = true;
    }
    if (err.details && 'object' === typeof err.details) {
        info.details = err.details;
    }
    if ('string' === typeof err.stack) {
        info.stack = err.stack;
    }
    return info;
}
function invalid_steps(message, details) {
    throw (0, common_1.error)('saga_invalid_steps', { message, ...(details || {}) });
}
/** Validate the step table up front so definition mistakes fail fast. */
function normalize_steps(steps) {
    if (!Array.isArray(steps) || 0 === steps.length) {
        invalid_steps('Saga step table must be a non-empty array.', {
            steps: Array.isArray(steps) ? '[]' : typeof steps,
        });
    }
    const names = new Set();
    steps.forEach((raw, index) => {
        if (null == raw || 'object' !== typeof raw || Array.isArray(raw)) {
            throw (0, common_1.error)('saga_step_invalid', {
                index,
                message: 'step must be an object',
            });
        }
        const step = raw;
        if (null != step.name) {
            if ('string' !== typeof step.name || '' === step.name.trim()) {
                throw (0, common_1.error)('saga_step_invalid', {
                    index,
                    message: 'step name must be a non-empty string',
                });
            }
            if (names.has(step.name)) {
                throw (0, common_1.error)('saga_duplicate_step', {
                    index,
                    name: step.name,
                });
            }
            names.add(step.name);
        }
        if (null != step.run && 'function' !== typeof step.run) {
            throw (0, common_1.error)('saga_step_invalid', {
                index,
                message: 'run must be a function',
            });
        }
        const has_forward_builder = 'function' === typeof step.run;
        const forward_spec = step.act !== undefined ? step.act : step.pattern;
        const has_forward_message = is_message(forward_spec) &&
            !('string' === typeof forward_spec && '' === forward_spec.trim());
        if (!has_forward_builder && !has_forward_message) {
            throw (0, common_1.error)('saga_missing_action', {
                index,
                name: step.name || `step_${index}`,
            });
        }
        const compensation = step.compensate !== undefined ? step.compensate : step.undo;
        if (null != compensation &&
            !is_message(compensation) &&
            'function' !== typeof compensation) {
            throw (0, common_1.error)('saga_step_invalid', {
                index,
                name: step.name || `step_${index}`,
                message: 'compensate must be a pattern string, message object, or function',
            });
        }
        if (null != step.msg &&
            ('object' !== typeof step.msg || Array.isArray(step.msg))) {
            throw (0, common_1.error)('saga_step_invalid', {
                index,
                name: step.name || `step_${index}`,
                message: 'msg must be an object',
            });
        }
    });
    return steps;
}
function make_step_report(step, index) {
    return {
        index,
        name: step.name || `step_${index}`,
        status: 'pending',
        compensation: { status: 'not_required', attempts: 0 },
    };
}
/** Resolve the forward message for a step (builder or static spec). */
async function resolve_forward_message(step, ctx) {
    if ('function' === typeof step.run) {
        const built = await step.run(ctx);
        if (!is_message(built)) {
            throw (0, common_1.error)('saga_step_invalid', {
                index: ctx.index,
                name: ctx.name,
                message: 'run() must return a pattern string or a message object',
            });
        }
        return built;
    }
    return (step.act !== undefined ? step.act : step.pattern);
}
/** Send a message through the normal Seneca action registry. */
async function send_message(instance, message, extra) {
    return null != extra
        ? await instance.post(message, extra)
        : await instance.post(message);
}
/** Run one compensation: registry message or direct function. */
async function run_compensation(instance, spec, ctx) {
    if ('function' === typeof spec) {
        const result = await spec(ctx);
        return { result };
    }
    const result = await instance.post(spec);
    return { pattern: describe_message(spec), result };
}
/**
 * Run a compensating step table on the given Seneca instance (or delegate).
 * Resolves with a {@link SagaReport}; it does not reject for business
 * failures unless `options.throw` is set.
 */
async function run_saga(instance, raw_steps, options) {
    const opts = options || {};
    const steps = normalize_steps(raw_steps);
    const saga_id = opts.id || `saga_${(0, nid_1.default)()}`;
    const started_at = Date.now();
    const started_iso = now_iso();
    const report = {
        sagaId: saga_id,
        name: opts.name || null,
        ok: false,
        status: 'failed',
        steps: steps.map(make_step_report),
        rollback: {
            status: 'none',
            order: [],
            compensated: [],
            skipped: [],
            failed: [],
        },
        startedAt: started_iso,
        data: opts.data,
    };
    const results = {};
    const base_ctx = {
        sagaId: saga_id,
        data: opts.data,
        results,
        seneca: instance,
    };
    let failure = null;
    // ---- Forward phase: table order, stop at the first failure. ----
    for (let index = 0; index < steps.length; index++) {
        const step_spec = steps[index];
        const step_report = report.steps[index];
        const ctx = {
            ...base_ctx,
            index,
            name: step_report.name,
        };
        step_report.status = 'executing';
        step_report.startedAt = now_iso();
        const step_started = Date.now();
        try {
            const message = await resolve_forward_message(step_spec, ctx);
            step_report.pattern = describe_message(message);
            const result = await send_message(instance, message, step_spec.msg);
            step_report.result = result;
            step_report.status = 'succeeded';
            results[step_report.name] = result;
        }
        catch (err) {
            step_report.status = 'failed';
            step_report.error = err;
            step_report.errorDetail = describe_saga_error(err);
            failure = { index, name: step_report.name, error: err };
            report.error = err;
            report.errorDetail = step_report.errorDetail;
            report.failure = {
                index,
                name: step_report.name,
                errorDetail: step_report.errorDetail,
            };
            step_report.finishedAt = now_iso();
            step_report.duration = Date.now() - step_started;
            break;
        }
        step_report.finishedAt = now_iso();
        step_report.duration = Date.now() - step_started;
    }
    // ---- Compensation phase: reverse of the SUCCEEDED steps only. ----
    const succeeded_reports = report.steps.filter((step_report) => step_report.status === 'succeeded');
    const rollback_order = [...succeeded_reports].reverse();
    if (failure) {
        // The compensation attempt order is the reverse of the successful run.
        report.rollback.order = rollback_order.map((step_report) => step_report.name);
        for (const step_report of rollback_order) {
            const step_spec = steps[step_report.index];
            const compensation_spec = step_spec.compensate !== undefined
                ? step_spec.compensate
                : step_spec.undo;
            const compensation_report = step_report.compensation;
            compensation_report.status = 'executing';
            compensation_report.attempts += 1;
            compensation_report.startedAt = now_iso();
            const compensation_started = Date.now();
            if (null == compensation_spec) {
                compensation_report.status = 'skipped';
                compensation_report.reason = 'not_defined';
                compensation_report.finishedAt = now_iso();
                compensation_report.duration = Date.now() - compensation_started;
                report.rollback.skipped.push({
                    index: step_report.index,
                    name: step_report.name,
                    reason: 'not_defined',
                });
                continue;
            }
            try {
                const comp_ctx = {
                    ...base_ctx,
                    index: step_report.index,
                    name: step_report.name,
                    result: step_report.result,
                    error: failure.error,
                };
                const comp_out = await run_compensation(instance, compensation_spec, comp_ctx);
                compensation_report.status = 'succeeded';
                compensation_report.result = comp_out.result;
                if (comp_out.pattern) {
                    compensation_report.pattern = comp_out.pattern;
                }
                report.rollback.compensated.push(step_report.name);
            }
            catch (comp_err) {
                // Record the compensation failure and KEEP going with earlier steps.
                compensation_report.status = 'failed';
                compensation_report.error = comp_err;
                compensation_report.errorDetail = describe_saga_error(comp_err);
                report.rollback.failed.push({
                    index: step_report.index,
                    name: step_report.name,
                    errorDetail: describe_saga_error(comp_err),
                });
            }
            compensation_report.finishedAt = now_iso();
            compensation_report.duration = Date.now() - compensation_started;
        }
        report.ok = false;
        if (report.rollback.failed.length > 0) {
            // At least one compensation broke; every earlier step was still attempted.
            report.rollback.status = 'failed';
            report.status = 'rollback_failed';
        }
        else if (rollback_order.length > 0) {
            // Every completed step had a compensation that succeeded (or was skipped).
            report.rollback.status = 'completed';
            report.status = 'rolled_back';
        }
        else {
            // The first step failed (or no step had succeeded): nothing to undo.
            report.rollback.status = 'none';
            report.status = 'failed';
        }
    }
    else {
        report.ok = true;
        report.status = 'completed';
        report.rollback.status = 'none';
    }
    report.finishedAt = now_iso();
    report.duration = Date.now() - started_at;
    if (opts.throw && !report.ok) {
        const code = report.status === 'rollback_failed'
            ? 'saga_rollback_failed'
            : 'saga_failed';
        const saga_error = (0, common_1.error)(code, {
            sagaId: saga_id,
            status: report.status,
            name: report.failure?.name || opts.name || null,
            index: report.failure?.index ?? null,
            message: report.errorDetail?.message || 'saga failed',
            rollback_failed_count: report.rollback.failed.length,
        });
        saga_error.report = report;
        throw saga_error;
    }
    return report;
}
/** Instance method: `seneca.saga(steps, options)`. `this` is the instance/delegate. */
function saga_api(steps, options) {
    return run_saga(this, steps, options);
}
exports.Saga = {
    run: run_saga,
    api: saga_api,
    describe_error: describe_saga_error,
};
exports.default = exports.Saga;
//# sourceMappingURL=saga.js.map