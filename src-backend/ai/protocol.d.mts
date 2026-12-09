import type { Observation, SimulationResult } from './types';

export const SCHEMA_VERSION: 1;
export const MAX_MESSAGE_BYTES: number;
export function isRecord(value: unknown): value is Record<string, unknown>;
export function normalizeObservation(frame: unknown, sessionId: string, observationId: number, engine: string): Observation;
export function decideExample(observation: Observation): unknown;
export function simulateDecision(decision: unknown, observation: Observation): SimulationResult;
