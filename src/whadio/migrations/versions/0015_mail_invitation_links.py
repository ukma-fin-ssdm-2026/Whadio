"""Mail workspace invitation links through the outbox.

Revision ID: 0015
Revises: 0014
"""

from alembic import op

revision: str = "0015"
down_revision: str | None = "0014"
branch_labels: tuple[str, ...] | None = None
depends_on: str | None = None

_KINDS = (
    "'share_access_request', 'recording_deletion_warning', 'hosted_eviction', "
    "'processing_finished', 'processing_failed', 'registration_link', 'password_reset', "
    "'sign_in_reminder'"
)


def upgrade() -> None:
    _replace_checks(
        f"kind IN ({_KINDS}, 'invitation_link')",
        "(recipient_user_id IS NULL) = (kind IN ('registration_link', 'invitation_link'))",
    )


def downgrade() -> None:
    op.execute("LOCK TABLE notification_outbox IN ACCESS EXCLUSIVE MODE")
    op.execute("""
        DO $$ BEGIN
            IF EXISTS (
                SELECT 1 FROM notification_outbox
                WHERE kind = 'invitation_link' AND sent_at IS NULL
            ) THEN
                RAISE EXCEPTION 'Downgrade would discard unsent invitation links';
            END IF;
        END $$;
    """)
    op.execute("DELETE FROM notification_outbox WHERE kind = 'invitation_link'")
    _replace_checks(
        f"kind IN ({_KINDS})", "(recipient_user_id IS NULL) = (kind = 'registration_link')"
    )


def _replace_checks(kind: str, recipient: str) -> None:
    for name, condition in (("kind", kind), ("recipient", recipient)):
        op.drop_constraint(
            op.f(f"ck_notification_outbox_{name}"), "notification_outbox", type_="check"
        )
        op.create_check_constraint(name, "notification_outbox", condition)
