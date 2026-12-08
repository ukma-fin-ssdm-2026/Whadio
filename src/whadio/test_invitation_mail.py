from uuid import uuid4

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from conftest import AsyncDatabase, Mailpit

from .accounts.enums import RegistrationMode
from .api.accounts.routes_redemption import PreviewRead
from .api.accounts.schemas import WorkspaceRead
from .api.settings import WebSettings

PUBLIC_URL = "https://whadio.example.com"
PASSWORD = uuid4().hex


@pytest.mark.slow
def test_emailed_invitation_link_opens_the_invitation(
    async_database: AsyncDatabase, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Arrange
    monkeypatch.setenv("WHADIO_PUBLIC_URL", PUBLIC_URL)
    mailpit, email = Mailpit(), f"{uuid4()}@example.com"
    verified = WebSettings.model_validate(
        {"registration_mode": RegistrationMode.VERIFIED, "broker": None}
    )

    async def scenario(session: AsyncSession) -> str:
        drainer = await mailpit.drainer(session, PUBLIC_URL)
        owner = await AsyncDatabase.add_account(session, PASSWORD)
        async with AsyncDatabase.api_client(session, web_settings=verified) as client:
            await client.post("/api/v1/sessions", json={"email": owner.email, "password": PASSWORD})
            created = await client.post("/api/v1/workspaces", json={"name": "Product team"})
            workspace_id = WorkspaceRead.model_validate_json(created.content).id
            # Act
            await client.post(
                f"/api/v1/workspaces/{workspace_id}/invitations",
                json={"email": email, "role": "member"},
            )
            await drainer.drain()
            link = mailpit.link_to(email, PUBLIC_URL)
            response = await client.post(
                f"/api/v1{link.path}/preview", json={"token": link.fragment.removeprefix("token=")}
            )
        return PreviewRead.model_validate_json(response.content).email

    # Assert
    assert async_database.run(scenario) == email
