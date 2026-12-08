import asyncio
import hashlib
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

import pytest

from ..audit.services import InvitationCancelled, MemberInvited
from ..shared.errors import Failure, RateLimitError, UseCaseError
from ..shared.pagination import ListWindow
from .enums import InvitationRole, InvitationStatus, RegistrationMode, WorkspaceRole
from .repositories import InvitationIssue, InvitationNames, InvitationWindow, WorkspaceInvitation
from .services import (
    INVITATION_LIFETIME,
    InvitationMail,
    InvitationRenewal,
    InvitationRequest,
    InvitationService,
    IssuedInvitation,
    RenewedInvitation,
)
from .tokens import generated_token_hash

NOW = datetime(2026, 10, 30, 12, 0, tzinfo=UTC)


class Invitations:
    async def delete_expired(self, now: datetime) -> int:
        del now
        return 0

    def __init__(self) -> None:
        self.personal: bool = False
        self.member: bool = False
        self.window: InvitationWindow = InvitationWindow(0, None)
        self.latest: datetime | None = None
        self.issued_hash: str | None = None
        self.issued_email: str | None = None
        self.invitation: WorkspaceInvitation = WorkspaceInvitation(
            uuid4(),
            uuid4(),
            "new@example.com",
            InvitationRole.MEMBER,
            InvitationStatus.PENDING,
            uuid4(),
            NOW,
            NOW + INVITATION_LIFETIME,
            None,
            WorkspaceRole.OWNER,
        )
        self.cancelled_pending: bool = True

    async def lock_inviter(self, user_id: UUID) -> None:
        del user_id

    async def workspace_is_personal(self, workspace_id: UUID) -> bool:
        del workspace_id
        return self.personal

    async def email_is_member(self, workspace_id: UUID, email: str) -> bool:
        del workspace_id, email
        return self.member

    async def inviter_window(self, inviter_id: UUID, since: datetime) -> InvitationWindow:
        del inviter_id, since
        return self.window

    async def latest_created_at(self, workspace_id: UUID, email: str) -> datetime | None:
        del workspace_id, email
        return self.latest

    async def issue(self, issue: InvitationIssue) -> tuple[WorkspaceInvitation, bool]:
        self.issued_hash = issue.token_hash
        self.issued_email = issue.email
        self.invitation = WorkspaceInvitation(
            self.invitation.invitation_id,
            issue.workspace_id,
            issue.email,
            issue.role,
            InvitationStatus.PENDING,
            issue.inviter_id,
            issue.now,
            issue.expires_at,
            None,
            issue.inviter_role,
        )
        return self.invitation, False

    async def pending(self, workspace_id: UUID, page: ListWindow) -> list[WorkspaceInvitation]:
        del workspace_id, page
        return [self.invitation]

    async def cancel(
        self, workspace_id: UUID, invitation_id: UUID, now: datetime
    ) -> tuple[WorkspaceInvitation, bool] | None:
        del workspace_id, invitation_id
        cancelled = WorkspaceInvitation(
            self.invitation.invitation_id,
            self.invitation.workspace_id,
            self.invitation.invited_email,
            self.invitation.role,
            InvitationStatus.CANCELLED,
            self.invitation.invited_by_user_id,
            self.invitation.created_at,
            self.invitation.expires_at,
            now,
            self.invitation.inviter_role,
        )
        return cancelled, self.cancelled_pending


class Memberships:
    def __init__(self, role: WorkspaceRole | None = WorkspaceRole.OWNER) -> None:
        self.role_value: WorkspaceRole | None = role

    async def role(self, workspace_id: UUID, user_id: UUID) -> WorkspaceRole | None:
        del workspace_id, user_id
        return self.role_value

    async def lock_role(self, workspace_id: UUID, user_id: UUID) -> WorkspaceRole | None:
        del workspace_id, user_id
        return self.role_value


class Audit:
    def __init__(self) -> None:
        self.events: list[MemberInvited | InvitationCancelled] = []

    async def write(self, event: MemberInvited | InvitationCancelled) -> None:
        self.events.append(event)


class MailQueue:
    def __init__(self) -> None:
        self.reserved: list[InvitationMail] = []

    async def reserve(self, mail: InvitationMail) -> None:
        self.reserved.append(mail)


def test_invitation_secret_is_stored_only_as_a_hash() -> None:
    # Arrange
    invitations, audit = Invitations(), Audit()
    actor_id, workspace_id = uuid4(), uuid4()

    async def scenario() -> tuple[
        str | None,
        str | None,
        str | None,
        list[MemberInvited | InvitationCancelled],
    ]:
        issued = await InvitationService(invitations, Memberships(), audit, MailQueue()).invite(
            actor_id,
            workspace_id,
            InvitationRequest(
                "New@Example.COM", InvitationRole.MODERATOR, RegistrationMode.INVITE_ONLY
            ),
            NOW,
        )
        return issued.token, invitations.issued_hash, invitations.issued_email, audit.events

    # Act
    token, stored_hash, email, events = asyncio.run(scenario())
    # Assert
    assert (
        token is not None and stored_hash == hashlib.sha256(token.encode()).hexdigest(),
        stored_hash != token,
        email,
        events,
    ) == (
        True,
        True,
        "new@example.com",
        [
            MemberInvited(
                actor_id,
                workspace_id,
                invitations.invitation.invitation_id,
                "Moderator",
                NOW,
            )
        ],
    )


def test_verified_mode_cooldown_has_retry_after_and_does_not_issue() -> None:
    # Arrange
    invitations = Invitations()
    invitations.latest = NOW - timedelta(hours=2)

    async def scenario() -> None:
        await InvitationService(invitations, Memberships(), Audit(), MailQueue()).invite(
            uuid4(),
            uuid4(),
            InvitationRequest("new@example.com", InvitationRole.MEMBER, RegistrationMode.VERIFIED),
            NOW,
        )

    # Act
    with pytest.raises(RateLimitError) as failure:
        asyncio.run(scenario())
    # Assert
    assert (failure.value.code, failure.value.retry_after, invitations.issued_hash) == (
        Failure.INVITATION_COOLDOWN,
        22 * 60 * 60,
        None,
    )


def test_member_cannot_list_invitations() -> None:
    # Arrange
    async def scenario() -> None:
        await InvitationService(
            Invitations(), Memberships(WorkspaceRole.MEMBER), Audit(), MailQueue()
        ).list_pending(uuid4(), uuid4(), ListWindow(21, None))

    # Act
    with pytest.raises(UseCaseError) as failure:
        asyncio.run(scenario())
    # Assert
    assert failure.value.code is Failure.INSUFFICIENT_ROLE


def test_repeated_cancellation_is_rejected_without_audit() -> None:
    # Arrange
    invitations, audit = Invitations(), Audit()
    invitations.cancelled_pending = False

    async def scenario() -> None:
        await InvitationService(invitations, Memberships(), audit, MailQueue()).cancel(
            uuid4(), uuid4(), invitations.invitation.invitation_id, NOW
        )

    # Act
    with pytest.raises(UseCaseError) as failure:
        asyncio.run(scenario())
    # Assert
    assert (failure.value.code, audit.events) == (Failure.INVITATION_NOT_PENDING, [])


def test_link_is_inactive_when_inviter_loses_authority() -> None:
    # Arrange
    invitation = Invitations().invitation
    demoted = WorkspaceInvitation(
        invitation.invitation_id,
        invitation.workspace_id,
        invitation.invited_email,
        invitation.role,
        invitation.status,
        invitation.invited_by_user_id,
        invitation.created_at,
        invitation.expires_at,
        invitation.responded_at,
        WorkspaceRole.MEMBER,
    )
    # Act
    active = demoted.link_active(NOW)
    # Assert
    assert not active


@pytest.mark.parametrize("offset", [-1, 0, 1])
def test_invitation_expiry_boundary(offset: int) -> None:
    # Arrange
    invitation = replace(Invitations().invitation, expires_at=NOW + timedelta(seconds=offset))
    # Act
    active = invitation.link_active(NOW)
    # Assert
    assert active == (offset > 0)


@pytest.mark.parametrize(
    ("personal", "member", "count", "expected"),
    [
        (True, True, 20, Failure.PERSONAL_WORKSPACE),
        (False, True, 20, Failure.ALREADY_MEMBER),
        (False, False, 20, Failure.INVITATION_LIMIT),
    ],
)
def test_invitation_checks_preserve_documented_order(
    *, personal: bool, member: bool, count: int, expected: Failure
) -> None:
    # Arrange
    invitations, audit = Invitations(), Audit()
    invitations.personal = personal
    invitations.member = member
    invitations.window = InvitationWindow(count, NOW)

    async def scenario() -> None:
        await InvitationService(invitations, Memberships(), audit, MailQueue()).invite(
            uuid4(),
            uuid4(),
            InvitationRequest("new@example.com", InvitationRole.MEMBER, RegistrationMode.VERIFIED),
            NOW,
        )

    # Act
    with pytest.raises(UseCaseError) as failure:
        asyncio.run(scenario())
    # Assert
    assert (failure.value.code, invitations.issued_hash, audit.events) == (expected, None, [])


ACTOR_ID, WORKSPACE_ID = uuid4(), uuid4()


def invite_in(
    mode: RegistrationMode, invitations: Invitations, mail: MailQueue, audit: Audit
) -> IssuedInvitation:
    return asyncio.run(
        InvitationService(invitations, Memberships(), audit, mail).invite(
            ACTOR_ID,
            WORKSPACE_ID,
            InvitationRequest("new@example.com", InvitationRole.MEMBER, mode),
            NOW,
        )
    )


def test_verified_invitation_reserves_its_mail_for_the_issued_link() -> None:
    # Arrange
    invitations, mail = Invitations(), MailQueue()
    # Act
    invite_in(RegistrationMode.VERIFIED, invitations, mail, Audit())
    # Assert
    assert mail.reserved == [
        InvitationMail(invitations.invitation.invitation_id, NOW, NOW + INVITATION_LIFETIME)
    ]


def test_verified_invitation_returns_no_link() -> None:
    # Act
    issued = invite_in(RegistrationMode.VERIFIED, Invitations(), MailQueue(), Audit())
    # Assert
    assert issued.url("https://whadio.example.com") is None


def test_verified_invitation_is_stored_as_a_hash_and_audited() -> None:
    # Arrange
    invitations, audit = Invitations(), Audit()
    # Act
    invite_in(RegistrationMode.VERIFIED, invitations, MailQueue(), audit)
    # Assert
    assert (invitations.issued_hash is not None, audit.events) == (
        True,
        [
            MemberInvited(
                ACTOR_ID, WORKSPACE_ID, invitations.invitation.invitation_id, "Member", NOW
            )
        ],
    )


def test_invite_only_invitation_reserves_no_mail() -> None:
    # Arrange
    mail = MailQueue()
    # Act
    invite_in(RegistrationMode.INVITE_ONLY, Invitations(), mail, Audit())
    # Assert
    assert mail.reserved == []


CURRENT = Invitations().invitation
NAMES = InvitationNames("Product team", "Olena Koval")


class InvitationTokens:
    def __init__(
        self, invitation: WorkspaceInvitation | None, names: InvitationNames | None = NAMES
    ) -> None:
        self.invitation: WorkspaceInvitation | None = invitation
        self.found_names: InvitationNames | None = names
        self.token_hash: str | None = None

    async def lock(self, invitation_id: UUID) -> WorkspaceInvitation | None:
        del invitation_id
        return self.invitation

    async def names(self, invitation_id: UUID) -> InvitationNames | None:
        del invitation_id
        return self.found_names

    async def replace_token(self, invitation_id: UUID, token_hash: str) -> None:
        del invitation_id
        self.token_hash = token_hash


def renew(tokens: InvitationTokens, now: datetime = NOW) -> RenewedInvitation | None:
    return asyncio.run(InvitationRenewal(tokens).renew(CURRENT.invitation_id, NOW, now))


def renewed_link(tokens: InvitationTokens) -> RenewedInvitation:
    renewed = renew(tokens)
    if renewed is None:
        raise AssertionError("the current link was not renewed")
    return renewed


def test_renewed_invitation_link_goes_to_the_invited_address_with_its_names() -> None:
    # Arrange
    tokens = InvitationTokens(CURRENT)
    # Act
    renewed = renewed_link(tokens)
    # Assert
    assert (renewed.email, renewed.url("https://whadio.example.com/"), renewed.names) == (
        "new@example.com",
        f"https://whadio.example.com/invitations/{CURRENT.invitation_id}#token={renewed.token}",
        NAMES,
    )


def test_invitation_renewal_stores_only_the_hash_of_the_new_token() -> None:
    # Arrange
    tokens = InvitationTokens(CURRENT)
    # Act
    renewed = renewed_link(tokens)
    # Assert
    assert tokens.token_hash == generated_token_hash(renewed.token)


@pytest.mark.parametrize(
    ("invitation", "renewed_at"),
    [
        pytest.param(None, NOW, id="deleted"),
        pytest.param(replace(CURRENT, created_at=NOW + timedelta(hours=1)), NOW, id="issued-again"),
        pytest.param(replace(CURRENT, status=InvitationStatus.CANCELLED), NOW, id="cancelled"),
        pytest.param(replace(CURRENT, status=InvitationStatus.ACCEPTED), NOW, id="accepted"),
        pytest.param(replace(CURRENT, status=InvitationStatus.DECLINED), NOW, id="declined"),
        pytest.param(replace(CURRENT, inviter_role=WorkspaceRole.MEMBER), NOW, id="demoted"),
        pytest.param(replace(CURRENT, inviter_role=None), NOW, id="inviter-left"),
        pytest.param(CURRENT, CURRENT.expires_at, id="expired"),
    ],
)
def test_invitation_renewal_refuses_a_link_that_can_no_longer_be_used(
    invitation: WorkspaceInvitation | None, renewed_at: datetime
) -> None:
    # Arrange
    tokens = InvitationTokens(invitation)
    # Act
    renewed = renew(tokens, renewed_at)
    # Assert
    assert (renewed, tokens.token_hash) == (None, None)


def test_invitation_renewal_refuses_a_link_whose_names_are_gone() -> None:
    # Arrange
    tokens = InvitationTokens(CURRENT, names=None)
    # Act
    renewed = renew(tokens)
    # Assert
    assert (renewed, tokens.token_hash) == (None, None)
