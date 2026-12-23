import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/**
 * A chat the AI attended for a contact that has an assigned advisor. One row per
 * "episode": it opens with the AI's first reply and closes (`advisorRepliedAt`)
 * when a human advisor writes to the contact. While it is open, the advisor never
 * took the chat. The schema is NOT created by this repo: it lives in the `ai` repo
 * as `migrations/075_ai_attended_chats.sql`, applied by hand with `psql`
 * (`synchronize` is always off). The decorators mirror that file.
 */
@Entity({ name: 'ai_attended_chats' })
@Index('idx_ai_attended_chats_loc_user_first', ['locationId', 'assignedUserId', 'aiFirstReplyAt'])
export class AiAttendedChat {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'location_id', type: 'text' })
  locationId!: string;

  @Column({ name: 'contact_id', type: 'text' })
  contactId!: string;

  /** The advisor assigned when the AI first replied; a later reassignment does not change it. */
  @Column({ name: 'assigned_user_id', type: 'text' })
  assignedUserId!: string;

  @Column({ name: 'ai_first_reply_at', type: 'timestamptz' })
  aiFirstReplyAt!: Date;

  @Column({ name: 'advisor_replied_at', type: 'timestamptz', nullable: true })
  advisorRepliedAt!: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}
