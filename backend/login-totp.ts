import { createHmac, timingSafeEqual } from "node:crypto";
import { R } from "redbean-node";
import type { Knex } from "knex";
import type { User } from "./models/user";

const periodSeconds = 30;

/** Dockge's legacy notp call uses the stored secret as the HMAC key. */
export function verifyLoginTotp(token: string, secret: string, now = Date.now()): boolean {
    if (!/^[0-9]{6}$/.test(token) || !secret) {
        return false;
    }
    const supplied = Buffer.from(token);
    const step = Math.floor(now / 1000 / periodSeconds);
    // Allow one interval of clock drift in either direction.
    for (const delta of [ -1, 0, 1 ]) {
        if (step + delta < 0) {
            continue;
        }
        const counter = Buffer.alloc(8);
        counter.writeBigUInt64BE(BigInt(step + delta));
        const hash = createHmac("sha1", secret).update(counter).digest();
        const offset = hash[hash.length - 1] & 0x0f;
        const code = (hash.readUInt32BE(offset) & 0x7fffffff) % 1000000;
        if (timingSafeEqual(supplied, Buffer.from(String(code).padStart(6, "0")))) {
            return true;
        }
    }
    return false;
}

/** Store the last used code atomically across both login transports. */
export async function consumeLoginTotp(user: User, token: string): Promise<boolean> {
    if (typeof user.twofa_secret !== "string" || !verifyLoginTotp(token, user.twofa_secret)) {
        return false;
    }
    const updated = await R.knex("user")
        .where({
            id: user.id,
            active: 1,
            password: user.password,
            twofa_status: 1,
            twofa_secret: user.twofa_secret,
        })
        .andWhere((where: Knex.QueryBuilder) => where.whereNull("twofa_last_token").orWhere("twofa_last_token", "!=", token))
        .update({ twofa_last_token: token });
    return updated === 1;
}
