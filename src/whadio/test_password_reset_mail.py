from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest
from httpx import ASGITransport, AsyncClient
from pydantic import HttpUrl
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from conftest import AsyncDatabase, SavepointTransactions

from .accounts.enums import RegistrationMode
from .api.app import create_app
from .api.composition import runtime_database
from .api.settings import WebSettings
from .notifications.models import NotificationOutbox
from .notifications.settings import NotificationSettings, OutboxSettings, SmtpSettings
from .scheduler.composition import notification_drainer


@pytest.mark.slow
def test_cleanup_before_a_repeat_reset_request_lets_no_second_email_through(
    async_database: AsyncDatabase,
) -> None:
    # Arrange
    settings = NotificationSettings(
        smtp=SmtpSettings(
            host="127.0.0.1", port=1025, starttls=False, from_address="whadio@localhost"
        ),
        public_url=HttpUrl("https://whadio.example.com"),
        outbox=OutboxSettings(retention=timedelta(minutes=1)),
    )
    verified = WebSettings.model_validate(
        {"registration_mode": RegistrationMode.VERIFIED, "broker": None}
    )

    async def scenario(session: AsyncSession) -> int | None:
        user = await AsyncDatabase.add_account(session, f"A1{uuid4().hex}")
        app = create_app(web_settings=verified)
        app.dependency_overrides[runtime_database] = lambda: SavepointTransactions(session)
        drainer = notification_drainer(settings, SavepointTransactions(session))
        if drainer is None:
            raise AssertionError("the relay is configured, so the scheduler drains")
        mail = select(func.count()).where(
            NotificationOutbox.recipient_user_id == user.user_id,
            NotificationOutbox.sent_at.is_(None),
        )
        async with AsyncClient(
            transport=ASGITransport(app), base_url="https://example.com"
        ) as client:
            await client.post("/api/v1/password-resets", json={"email": user.email})
            await session.execute(
                update(NotificationOutbox)
                .where(NotificationOutbox.recipient_user_id == user.user_id)
                .values(sent_at=datetime.now(UTC) - timedelta(minutes=2))
            )
            # Act
            await drainer.remove_finished()
            await client.post("/api/v1/password-resets", json={"email": user.email})
        return await session.scalar(mail)

    # Assert
    assert async_database.run(scenario) == 0
