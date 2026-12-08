from datetime import UTC, datetime
from uuid import UUID, uuid4

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from conftest import AsyncDatabase

from ..access_policy.contracts import MeetingScope
from .enums import AccessMode, RevisionType
from .models import Folder, Speaker, Transcript, TranscriptRevision
from .repositories import MeetingRepository

pytestmark = pytest.mark.slow


def test_locked_scopes_are_the_workspaces_meetings_in_id_order(
    async_database: AsyncDatabase,
) -> None:
    # Arrange
    async def scenario(session: AsyncSession) -> tuple[list[MeetingScope], list[MeetingScope]]:
        owner, folder_id = await AsyncDatabase.add_workspace(session)
        folder = await session.get(Folder, folder_id)
        assert folder is not None
        restricted = await AsyncDatabase.add_meeting(
            session, (owner, folder_id), access_mode=AccessMode.RESTRICTED
        )
        open_meeting = await AsyncDatabase.add_meeting(session, (owner, folder_id))
        elsewhere = await AsyncDatabase.add_meeting(
            session, await AsyncDatabase.add_workspace(session)
        )
        expected = sorted(
            [
                MeetingScope(restricted, folder.workspace_id, owner, restricted=True),
                MeetingScope(open_meeting, folder.workspace_id, owner, restricted=False),
            ],
            key=lambda scope: scope.meeting_id,
        )
        # Act
        found = await MeetingRepository(session).lock_scopes(
            folder.workspace_id, [elsewhere, open_meeting, restricted]
        )
        return found, expected

    found, expected = async_database.run(scenario)

    # Assert
    assert found == expected


def test_unnamed_speaker_lookup_uses_only_current_transcript_revisions(
    async_database: AsyncDatabase,
) -> None:
    # Arrange
    async def scenario(session: AsyncSession) -> tuple[set[UUID], UUID]:
        owner, folder_id = await AsyncDatabase.add_workspace(session)
        unnamed = await AsyncDatabase.add_meeting(session, (owner, folder_id))
        named = await AsyncDatabase.add_meeting(session, (owner, folder_id))
        old_name_only = await AsyncDatabase.add_meeting(session, (owner, folder_id))
        now = datetime.now(UTC)

        async def transcript(meeting_id: UUID, names: tuple[str, ...]) -> UUID:
            transcript_id = uuid4()
            revisions = [uuid4() for _ in names]
            session.add(
                Transcript(
                    transcript_id=transcript_id,
                    meeting_id=meeting_id,
                    language="uk",
                    model_name="test",
                    created_at=now,
                    current_revision_id=revisions[-1],
                )
            )
            for index, revision_id in enumerate(revisions):
                session.add(
                    TranscriptRevision(
                        revision_id=revision_id,
                        transcript_id=transcript_id,
                        revision_type=(
                            RevisionType.ORIGINAL if index == 0 else RevisionType.EDITED
                        ),
                        created_at=now,
                        edited_by_user_id=None,
                    )
                )
            await session.flush()
            for revision_id, name in zip(revisions, names, strict=True):
                session.add(Speaker(speaker_id=uuid4(), revision_id=revision_id, display_name=name))
            await session.flush()
            return meeting_id

        await transcript(unnamed, ("Speaker 1",))
        await transcript(named, ("Alice",))
        await transcript(old_name_only, ("Speaker 2", "Bob"))

        # Act
        found = await MeetingRepository(session).unnamed_speaker_meetings(
            [unnamed, named, old_name_only]
        )
        return found, unnamed

    found, unnamed = async_database.run(scenario)

    # Assert
    assert found == {unnamed}
