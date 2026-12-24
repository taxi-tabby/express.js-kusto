import { NextFunction, Request, Response } from 'express';

export default [
    (req: Request, res: Response, next: NextFunction) => {
        if (req.headers['x-block'] === 'raw') {
            res.status(401).json({ guard: 'raw' });
            return;
        }
        next();
    },
];
