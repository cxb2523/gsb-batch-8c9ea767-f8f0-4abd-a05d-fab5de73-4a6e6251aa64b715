from fastapi import HTTPException, status


class CredentialsException(HTTPException):
    def __init__(self):
        super().__init__(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid credentials",
            headers={"WWW-Authenticate": "Bearer"},
        )


class UserExistsException(HTTPException):
    def __init__(self):
        super().__init__(
            status_code=status.HTTP_409_CONFLICT,
            detail="Email already registered",
        )


class AgnesAPIException(HTTPException):
    def __init__(self, detail: str):
        super().__init__(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"Agnes API error: {detail}",
        )


class LocalImageNotFoundException(HTTPException):
    """本机图片地址指向的文件在落盘目录中不存在。"""

    def __init__(self, url: str, expected_path: str):
        super().__init__(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"本地图片文件不存在: {url}（查找路径: {expected_path}）",
        )


class NotFoundException(HTTPException):
    def __init__(self, entity: str):
        super().__init__(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"{entity} not found",
        )
