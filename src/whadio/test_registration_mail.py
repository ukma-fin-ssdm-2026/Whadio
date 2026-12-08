from uuid import uuid4

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from conftest import AsyncDatabase, Mailpit

from .accounts.enums import RegistrationMode
from .api.settings import WebSettings

PUBLIC_URL = "https://whadio.example.com"


@pytest.mark.slow
def test_emailed_registration_link_creates_the_account(async_database: AsyncDatabase) -> None:
    # Arrange
    mailpit, email = Mailpit(), f"{uuid4()}@example.com"
    verified = WebSettings.model_validate(
        {"registration_mode": RegistrationMode.VERIFIED, "broker": None}
    )

    async def scenario(session: AsyncSession) -> int:
        drainer = await mailpit.drainer(session, PUBLIC_URL)
        async with AsyncDatabase.api_client(session, web_settings=verified) as client:
            # Act
            await client.post("/api/v1/registrations", json={"email": email})
            await drainer.drain()
            link = mailpit.link_to(email, PUBLIC_URL)
            response = await client.post(
                f"/api/v1{link.path}/complete",
                json={
                    "token": link.fragment.removeprefix("token="),
                    "name": "Alice",
                    "password": f"A1{uuid4().hex}",
                    "accept_terms": True,
                },
            )
        return response.status_code

    # Assert
    assert async_database.run(scenario) == 201
