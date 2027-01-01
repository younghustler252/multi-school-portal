/*
| PER-SCHOOL FAIR DISPATCH FOR EXPORT WORK (R2.4 W5, S3-B).
| Every school has its own FIFO lane of class-render jobs. A ring lists the schools that have work; each dispatch takes the school at the head of the ring, hands out
| that school's OLDEST job, and puts the school at the back of the ring if it still has work. One school with a thousand classes therefore never delays another school
| by more than one job. Enqueue, dispatch and acknowledge are each ONE Lua script, so concurrent workers cannot hand the same job out twice or skip a school.
| A per-school in-flight limit (leases that expire, so a crashed worker frees its slot) is applied inside the same script. 0 means "no limit".
| The dispatcher is only started when the controls say dispatch is enabled (see report-pdf-controls: production needs the explicit authorization flag).
*/
import { randomUUID } from "node:crypto";

export interface RedisEval { eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown> }
export interface ExportJob { schoolId: string; tenantSchema: string; exportId: string; itemId: string }
/** A job as handed to one worker. The token names that hand-out: only it can release the in-flight slot. */
export type DispatchedJob = ExportJob & { dispatchToken: string };

const P = "rcx:";
const ENQUEUE = `
local lane = KEYS[1]
local ring = KEYS[2]
local inring = KEYS[3]
redis.call('RPUSH', lane, ARGV[2])
if redis.call('SADD', inring, ARGV[1]) == 1 then redis.call('RPUSH', ring, ARGV[1]) end
return redis.call('LLEN', lane)
`;
const NEXT = `
local ring = KEYS[1]
local inring = KEYS[2]
local now = tonumber(ARGV[1])
local leaseMs = tonumber(ARGV[2])
local maxActive = tonumber(ARGV[3])
local prefix = ARGV[4]
local n = redis.call('LLEN', ring)
for i = 1, n do
  local school = redis.call('LPOP', ring)
  if not school then return false end
  local lane = prefix .. 'lane:' .. school
  local active = prefix .. 'active:' .. school
  if redis.call('LLEN', lane) == 0 then
    redis.call('SREM', inring, school)
  else
    redis.call('ZREMRANGEBYSCORE', active, '-inf', now)
    if maxActive > 0 and redis.call('ZCARD', active) >= maxActive then
      redis.call('RPUSH', ring, school)
    else
      local payload = redis.call('LPOP', lane)
      local job = cjson.decode(payload)
      job.dispatchToken = ARGV[5]
      redis.call('ZADD', active, now + leaseMs, ARGV[5])
      if redis.call('LLEN', lane) > 0 then redis.call('RPUSH', ring, school) else redis.call('SREM', inring, school) end
      return cjson.encode(job)
    end
  end
end
return false
`;
const ACK = `return redis.call('ZREM', KEYS[1], ARGV[1])`;

export class ExportDispatcher {
	constructor(private readonly redis: RedisEval, private readonly prefix: string = P) {}
	private laneKey(schoolId: string) { return `${this.prefix}lane:${schoolId}`; }

	async enqueue(job: ExportJob): Promise<void> {
		await this.redis.eval(ENQUEUE, 3, this.laneKey(job.schoolId), `${this.prefix}ring`, `${this.prefix}inring`, job.schoolId, JSON.stringify(job));
	}

	/** The next job in fair order, or null. `maxActive` 0/undefined = unlimited in-flight jobs per school. */
	async next(now: number, leaseMs: number, maxActive: number | null): Promise<DispatchedJob | null> {
		const r = await this.redis.eval(NEXT, 2, `${this.prefix}ring`, `${this.prefix}inring`, now, leaseMs, maxActive ?? 0, this.prefix, randomUUID());
		return typeof r === "string" ? (JSON.parse(r) as DispatchedJob) : null;
	}

	/** Releases this hand-out's slot only. A worker acknowledging after its lease lapsed cannot release the slot of a later hand-out of the same item. */
	async ack(job: DispatchedJob): Promise<void> {
		await this.redis.eval(ACK, 1, `${this.prefix}active:${job.schoolId}`, job.dispatchToken);
	}
}
