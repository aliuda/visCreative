// RFC 0062, for every turn any hand-over test starts: from Start on, whatever starts in the lead's session belongs to the
// hand-over, and nothing starts there before the author's task. Kept in the project's own database, so a test that copies or
// reopens it keeps the record.
import { expect } from 'vitest'
import type { SpaceDb } from '@vis/storage'

export function watchTurns({ $client }: Pick<SpaceDb, '$client'>) {
  $client.exec(`
    create table if not exists test_waiting (hand_over_id text primary key);
    create table if not exists test_stray (turn_id text, why text);
    create trigger if not exists test_begins after update of status on hand_overs when old.status = 'prepared' and new.status = 'active' begin
      insert into test_waiting values (new.id);
    end;
    create trigger if not exists test_turn after insert on turns begin
      insert into test_stray select new.id, 'does not belong to the hand-over' from hand_overs
        where lead_session_id = new.session_id and status <> 'ended' and (status = 'prepared' or id is not (select hand_over_id from sessions where id = new.session_id));
      insert into test_stray select new.id, 'begins the hand-over without the task' from test_waiting join hand_overs on hand_overs.id = hand_over_id
        where lead_session_id = new.session_id and (select author_sent = 0 or work_delivery_id is not null from messages where id = new.message_id);
      delete from test_waiting where hand_over_id in (select id from hand_overs where lead_session_id = new.session_id);
    end`)
}

/** For a test whose database must hold nothing of ours, such as an exported one. */
export function unwatchTurns(db: Pick<SpaceDb, '$client'>) {
  expectNoStrayTurns(db)
  db.$client.exec('drop trigger test_begins; drop trigger test_turn; drop table test_waiting; drop table test_stray')
}

export const expectNoStrayTurns = ({ $client }: Pick<SpaceDb, '$client'>) => expect($client.prepare('select turn_id, why from test_stray').all()).toEqual([])
